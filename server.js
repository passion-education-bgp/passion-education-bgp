const express = require('express');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();

// ==================== PERMANENT CLOUD DATABASE (MONGODB ATLAS — v66) ====================
let mongoCol = null;
let cloudDbStatus = 'local_disk_only';

async function initCloudDb() {
  const uri = (process.env.MONGODB_URI || '').trim();
  if (!uri) {
    cloudDbStatus = 'local_disk_only';
    return;
  }
  try {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    mongoCol = client.db(process.env.MONGODB_DB_NAME || 'passion_education').collection('kv_store');
    cloudDbStatus = 'mongodb_connected';
    console.log('✅ MongoDB Cloud Database Connected (Permanent Persistence Active)');
    // Hydrate local JSON caches from permanent cloud on startup/restart
    const mapping = [
      { key: 'db', file: DB_FILE },
      { key: 'site_data', file: SITE_DATA_FILE },
      { key: 'crm', file: CRM_FILE }
    ];
    for (const item of mapping) {
      const doc = await mongoCol.findOne({ _id: item.key });
      if (doc && doc.data && typeof doc.data === 'object') {
        fs.writeFileSync(item.file, JSON.stringify(doc.data, null, 2), 'utf8');
        console.log(`☁️ Hydrated ${item.key} from MongoDB Cloud`);
      } else if (fs.existsSync(item.file)) {
        try {
          const seed = JSON.parse(fs.readFileSync(item.file, 'utf8'));
          await mongoCol.updateOne({ _id: item.key }, { $set: { data: seed, updatedAt: Date.now() } }, { upsert: true });
          console.log(`☁️ Seeded initial ${item.key} to MongoDB Cloud`);
        } catch (e) {}
      }
    }
  } catch (err) {
    cloudDbStatus = 'mongodb_error: ' + (err.message || 'connect_failed');
    console.error('MongoDB Cloud connect error:', err.message);
  }
}

function pushCloudDoc(key, data) {
  if (!mongoCol) return;
  mongoCol.updateOne(
    { _id: key },
    { $set: { data, updatedAt: Date.now() } },
    { upsert: true }
  ).catch((err) => console.error(`MongoDB sync error (${key}):`, err.message));
}

const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '2026';
const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
const DEV_SUPER_EMAIL = 'rawatbrotherseducation2016@gmail.com';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const RZP_SECRET_FILE = path.join(__dirname, 'data', 'razorpay_secrets.json');
function getRazorpayCreds() {
  let keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  let keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if ((!keyId || !keySecret) && fs.existsSync(RZP_SECRET_FILE)) {
    try {
      const j = JSON.parse(fs.readFileSync(RZP_SECRET_FILE, 'utf8'));
      if (!keyId && j.keyId) keyId = String(j.keyId).trim();
      if (!keySecret && j.keySecret) keySecret = String(j.keySecret).trim();
    } catch (e) {}
  }
  return { keyId, keySecret };
}
const MERCHANT_UPI_ID = process.env.MERCHANT_UPI_ID || '';

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PDF_DIR = path.join(__dirname, 'uploads', 'pdfs');
const PHOTO_DIR = path.join(__dirname, 'uploads', 'photos');
const QIMG_DIR = path.join(__dirname, 'uploads', 'question_images');

[DATA_DIR, PDF_DIR, PHOTO_DIR, QIMG_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use('/data', (req, res) => res.status(403).json({ error: 'Forbidden' }));
app.use(express.static(__dirname));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const DEFAULT_DB = {
  students: [],
  courses: [],
  bundles: [],
  videos: [],
  notices: [],
  tests: [],
  notes: [],
  feedbacks: [],
  doubts: [],
  orders: [],
  team: []
};

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2), 'utf8');
    return JSON.parse(JSON.stringify(DEFAULT_DB));
  }
  const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  for (const k of Object.keys(DEFAULT_DB)) {
    if (!Array.isArray(db[k])) db[k] = [];
  }
  return db;
}

function writeDB(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  pushCloudDoc('db', db);
}

function getAdminRole(email, db) {
  const em = String(email || '').trim().toLowerCase();
  if (!em) return null;
  if (!OWNER_EMAIL || em === OWNER_EMAIL || em === DEV_SUPER_EMAIL) return 'owner';
  const found = (db.team || []).find((m) => m.email.toLowerCase() === em);
  return found ? found.role : null;
}

function requireAdmin(req, res, next) {
  const pin = req.headers['x-admin-pin'] || (req.body && req.body.pin) || req.query.pin;
  const email = req.headers['x-admin-email'] || (req.body && req.body.email) || req.query.email || OWNER_EMAIL;
  if (String(pin) !== String(ADMIN_PIN)) {
    return res.status(401).json({ error: 'अमान्य एडमिन PIN (Invalid Admin PIN)' });
  }
  const db = readDB();
  const role = getAdminRole(email, db);
  if (!role) {
    return res.status(403).json({ error: 'इस Gmail आईडी को बैकएंड एक्सेस की अनुमति नहीं है।' });
  }
  req.adminRole = role;
  req.adminEmail = String(email).trim().toLowerCase();
  next();
}

// --- CSV MCQ PARSER (question,optionA,optionB,optionC,optionD,answer,explanation,imageUrl) ---
function parseCsvMcqs(csvText) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim());
  const questions = [];
  for (let i = 0; i < lines.length; i++) {
    const row = [];
    let cur = '', inQ = false;
    for (let ch of lines[i]) {
      if (ch === '"') inQ = !inQ;
      else if (ch === ',' && !inQ) { row.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    row.push(cur.trim());
    if (i === 0 && /question/i.test(row[0])) continue;
    if (row.length < 6 || !row[0]) continue;
    const options = [row[1], row[2], row[3], row[4]].filter(Boolean);
    const ansTok = (row[5] || 'A').trim().toUpperCase();
    let answer = /[A-E]/.test(ansTok) ? ansTok.charCodeAt(0) - 65 : Math.max(0, Number(ansTok) - 1);
    if (answer >= options.length) answer = 0;
    questions.push({
      q: row[0],
      options,
      answer,
      explanation: row[6] || '',
      imageUrl: row[7] || ''
    });
  }
  return questions;
}

// --- PDF / TEXT MCQ PARSER ---
function parseMcqText(rawText) {
  const text = String(rawText || '').replace(/\r/g, '\n');
  const blocks = text.split(/(?=(?:^|\n)\s*(?:Q\.?|प्र\.?)?\s*\d+[\.\)]\s+)/i).filter((b) => b.trim().length > 10);
  const questions = [];
  for (const block of blocks) {
    const qMatch = block.match(/^\s*(?:Q\.?|प्र\.?)?\s*\d+[\.\)]\s*([\s\S]+?)(?=(?:\n|\s)\s*(?:\(?[Aअ]\)?[\.\)]))/i);
    if (!qMatch) continue;
    const qText = qMatch[1].replace(/\s+/g, ' ').trim();
    const optRegex = /(?:\(?([A-Eअ-इ])\)?[\.\)])\s*([\s\S]+?)(?=(?:\s*\(?[A-Eअ-इ]\)?[\.\)]|\s*(?:Ans|Answer|उत्तर|Exp|व्याख्या)\s*[:\-]|$))/gi;
    const options = [];
    let m;
    while ((m = optRegex.exec(block)) !== null) {
      const val = m[2].replace(/\s+/g, ' ').trim();
      if (val && options.length < 5) options.push(val);
    }
    if (options.length < 2) continue;
    let answerIdx = 0;
    const ansMatch = block.match(/(?:Ans|Answer|उत्तर)\s*[:\-]\s*\(?([A-E1-5])\)?/i);
    if (ansMatch) {
      const token = ansMatch[1].toUpperCase();
      answerIdx = /[A-E]/.test(token) ? token.charCodeAt(0) - 65 : Math.max(0, Number(token) - 1);
    }
    const expMatch = block.match(/(?:Exp|Explanation|व्याख्या)\s*[:\-]\s*([\s\S]+)$/i);
    questions.push({
      q: qText,
      options,
      answer: answerIdx < options.length ? answerIdx : 0,
      explanation: expMatch ? expMatch[1].replace(/\s+/g, ' ').trim() : '',
      imageUrl: ''
    });
  }
  return questions;
}

// --- GEMINI AI HELPER (EXPLAINER + DOUBT CHATBOT) ---
async function callGeminiAI(prompt) {
  if (!GEMINI_API_KEY) return null;
  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
      }
    );
    const data = await resp.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || null;
  } catch (e) {
    return null;
  }
}

const makeStorage = (dir, prefix) =>
  multer.diskStorage({
    destination: (req, file, cb) => cb(null, dir),
    filename: (req, file, cb) => cb(null, `${prefix}_${Date.now()}_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`)
  });

const uploadPdf = multer({ storage: makeStorage(PDF_DIR, 'pdf'), limits: { fileSize: 25 * 1024 * 1024 } });
const uploadPhoto = multer({ storage: makeStorage(PHOTO_DIR, 'student'), limits: { fileSize: 5 * 1024 * 1024 } });
const uploadQImg = multer({ storage: makeStorage(QIMG_DIR, 'qimg'), limits: { fileSize: 5 * 1024 * 1024 } });

// --- ROUTES ---
app.get('/api/health', (req, res) => res.json({ ok: true, version: '3.0.0', aiEnabled: Boolean(GEMINI_API_KEY) }));

// Question Image Upload
app.post('/api/upload/question-image', requireAdmin, uploadQImg.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'इमेज फाइल नहीं मिली' });
  res.json({ imageUrl: `/uploads/question_images/${req.file.filename}` });
});

// AI Question Explanation Generator
app.post('/api/ai/explain', async (req, res) => {
  const { question, options, correctOption } = req.body || {};
  const prompt = `आप Passion Education Bhagalpur (CTET & BPSC TRE) के विशेषज्ञ शिक्षक हैं। नीचे दिए गए प्रश्न का सरल, सटीक हिंदी में 2-3 वाक्यों का एक्सप्लेनेशन लिखें:\nप्रश्न: ${question}\nसही उत्तर: ${correctOption}`;
  const aiText = await callGeminiAI(prompt);
  res.json({
    explanation: aiText || `सही उत्तर "${correctOption}" है। यह तथ्य NCERT तथा BPSC/CTET पाठ्यक्रम के अनुसार परीक्षा में बार-बार पूछा जाता है।`
  });
});

// AI Doubt Chatbot + WhatsApp Escalation Log
app.post('/api/ai/chat', async (req, res) => {
  const { message, studentName } = req.body || {};
  const db = readDB();
  db.doubts.unshift({ id: 'd_' + Date.now(), studentName: studentName || 'Student', message, at: new Date().toISOString() });
  writeDB(db);

  const prompt = `आप "Passion Education with Hasan Mathematics Bhagalpur" के AI स्टडी असिस्टेंट हैं। छात्र (${studentName || 'छात्र'}) का प्रश्न है: "${message}"। सरल, मददगार हिंदी में संक्षिप्त उत्तर दें। यदि यह फीस या बैच से जुड़ा हो तो ऑफिस नंबर 6202549337 बताएं।`;
  const aiReply = await callGeminiAI(prompt);
  res.json({
    reply: aiReply || `आपके प्रश्न "${message}" को नोट कर लिया गया है। विस्तृत मार्गदर्शन या लाइव समाधान के लिए नीचे दिए WhatsApp बटन से सीधे सर (6202549337) को भेजें।`,
    whatsappUrl: ''
  });
});

// Multi-Subject Course Builder API
app.get('/api/courses', (req, res) => res.json(readDB().courses));
app.post('/api/courses', requireAdmin, (req, res) => {
  const db = readDB();
  const item = {
    id: 'c_' + Date.now(),
    status: req.body.status || 'current',
    statusLabel: req.body.status === 'upcoming' ? 'नया बैच' : 'चल रहा है',
    title: req.body.title,
    fee: req.body.fee || 'ऑफिस में संपर्क करें',
    schedule: req.body.schedule || 'नियमित बैच',
    mode: req.body.mode || 'ऑफलाइन + ऑनलाइन',
    curriculum: Array.isArray(req.body.curriculum) ? req.body.curriculum : [],
    desc: req.body.desc || '',
    poster: req.body.poster || '/assets/full_logo.jpg'
  };
  db.courses.unshift(item);
  writeDB(db);
  res.status(201).json(item);
});

// Book & PDF Combo Bundles API
app.get('/api/bundles', (req, res) => res.json(readDB().bundles));
app.post('/api/bundles', requireAdmin, (req, res) => {
  const db = readDB();
  const item = {
    id: 'b_' + Date.now(),
    title: req.body.title,
    originalPrice: req.body.originalPrice || '₹299',
    offerPrice: req.body.offerPrice || '₹149',
    items: Array.isArray(req.body.items) ? req.body.items : [],
    desc: req.body.desc || ''
  };
  db.bundles.unshift(item);
  writeDB(db);
  res.status(201).json(item);
});

// Tests: CSV + PDF + Manual with Images & Explanations
app.get('/api/tests', (req, res) => res.json(readDB().tests));
app.post('/api/tests/from-csv', requireAdmin, uploadPdf.single('csvFile'), (req, res) => {
  let csvText = req.body.csvText || '';
  if (req.file) csvText = fs.readFileSync(req.file.path, 'utf8');
  const questions = parseCsvMcqs(csvText);
  const db = readDB();
  const item = {
    id: 't_' + Date.now(),
    title: req.body.title || 'नया CSV टेस्ट',
    exam: req.body.exam || 'BPSC TRE 4',
    mode: 'online',
    durationMin: Number(req.body.durationMin) || Math.max(10, questions.length),
    fee: req.body.fee || 'फ्री',
    questions,
    createdAt: new Date().toISOString().slice(0, 10)
  };
  db.tests.unshift(item);
  writeDB(db);
  res.status(201).json({ test: item, parsedCount: questions.length });
});

app.post('/api/tests/from-pdf', requireAdmin, uploadPdf.single('pdfFile'), async (req, res) => {
  try {
    let extractedText = req.body.rawText || '';
    let pdfUrl = req.body.pdfUrl || '';
    if (req.file) {
      pdfUrl = `/uploads/pdfs/${req.file.filename}`;
      const parsed = await pdfParse(fs.readFileSync(req.file.path));
      extractedText = parsed.text || extractedText;
    }
    const questions = parseMcqText(extractedText);
    const db = readDB();
    const item = {
      id: 't_' + Date.now(),
      title: req.body.title || 'नया PDF टेस्ट',
      exam: req.body.exam || 'BPSC TRE 4',
      mode: questions.length > 0 ? 'online' : 'pdf',
      durationMin: Number(req.body.durationMin) || Math.max(10, questions.length),
      fee: req.body.fee || 'फ्री',
      pdfUrl,
      questions,
      createdAt: new Date().toISOString().slice(0, 10)
    };
    db.tests.unshift(item);
    writeDB(db);
    res.status(201).json({ test: item, parsedCount: questions.length });
  } catch (err) {
    res.status(500).json({ error: 'PDF प्रोसेस करने में त्रुटि हुई', details: err.message });
  }
});

// Students, Notices, Notes, Videos, Feedbacks
app.post('/api/students', (req, res) => {
  const { name, age, mobile, email, targetExam } = req.body || {};
  if (!name || (!mobile && !email)) return res.status(400).json({ error: 'Name and Mobile/Email required' });
  const db = readDB();
  const idx = db.students.findIndex((s) => (mobile && s.mobile === mobile) || (email && s.email && s.email.toLowerCase() === email.toLowerCase()));
  const rec = { id: idx >= 0 ? db.students[idx].id : 'st_' + Date.now(), name, age: age || '', mobile: mobile || '', email: email || '', targetExam: targetExam || 'CTET', registeredAt: new Date().toLocaleDateString('hi-IN') };
  if (idx >= 0) db.students[idx] = rec; else db.students.unshift(rec);
  writeDB(db);
  res.status(201).json(rec);
});
app.get('/api/students', requireAdmin, (req, res) => res.json(readDB().students));
app.get('/api/students/export.csv', requireAdmin, (req, res) => {
  const rows = readDB().students.map((s) => [s.name, s.age, s.mobile, s.email, s.targetExam, s.registeredAt].map((v) => `"${String(v || '').replace(/"/g, '""')}"`).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="passion_education_students.csv"');
  res.send('\uFEFFName,Age,Mobile,Email,TargetExam,RegisteredAt\n' + rows);
});

app.get('/api/notices', (req, res) => res.json(readDB().notices));
app.post('/api/notices', requireAdmin, (req, res) => {
  const db = readDB();
  const item = { id: 'n_' + Date.now(), category: req.body.category || 'general', badge: req.body.badge || 'सूचना', date: req.body.date || 'आज', title: req.body.title, desc: req.body.desc, pinned: true };
  db.notices.unshift(item); writeDB(db); res.status(201).json(item);
});

app.get('/api/notes', (req, res) => res.json(readDB().notes));
app.post('/api/notes', requireAdmin, uploadPdf.single('pdfFile'), (req, res) => {
  const db = readDB();
  const pdfUrl = req.file ? `/uploads/pdfs/${req.file.filename}` : (req.body.pdfUrl || '');
  const item = { id: 'pdf_' + Date.now(), examCat: req.body.examCat || 'BPSC', paper: req.body.paper || 'All', subject: req.body.subject || 'सामान्य', type: req.body.type === 'paid' ? 'paid' : 'free', priceLabel: req.body.priceLabel || 'फ्री', title: req.body.title, meta: req.body.meta || 'Notes by Anand Arya', desc: req.body.desc || '', pdfUrl };
  db.notes.unshift(item); writeDB(db); res.status(201).json(item);
});

app.get('/api/videos', (req, res) => res.json(readDB().videos));
app.post('/api/videos', requireAdmin, (req, res) => {
  const db = readDB();
  const item = { id: 'v_' + Date.now(), subject: req.body.subject || 'Orientation', title: req.body.title, teacher: req.body.teacher || 'Anand Arya', url: req.body.url || 'https://www.youtube.com/@passionedu_bgp' };
  db.videos.unshift(item); writeDB(db); res.status(201).json(item);
});

app.get('/api/feedback', (req, res) => res.json(readDB().feedbacks));
app.post('/api/feedback', uploadPhoto.single('photo'), (req, res) => {
  const db = readDB();
  const photo = req.file ? `/uploads/photos/${req.file.filename}` : (req.body.photo || '');
  const item = { id: 'fb_' + Date.now(), name: req.body.name, batch: req.body.batch || 'CTET बैच', rating: Number(req.body.rating) || 5, message: req.body.message, photo, date: new Date().toLocaleDateString('hi-IN') };
  db.feedbacks.unshift(item); writeDB(db); res.status(201).json(item);
});


// --- SECURE PAYMENT GATEWAY (RAZORPAY + UPI UTR VERIFICATION) ---
// Note: Link your Primary SBI Account securely inside Razorpay Dashboard KYC (never hardcode bank/CIF numbers in code).
app.get('/api/payments/config', (req, res) => {
  const { keyId, keySecret } = getRazorpayCreds();
  const envPermanent = Boolean((process.env.RAZORPAY_KEY_ID || '').trim() && (process.env.RAZORPAY_KEY_SECRET || '').trim());
  res.json({
    razorpayEnabled: Boolean(keyId && keySecret),
    razorpayKeyId: keyId || '',
    razorpaySource: envPermanent ? 'env_permanent' : (keyId && keySecret ? 'disk_temp' : 'none'),
    merchantUpiId: MERCHANT_UPI_ID || '',
    settlementAccountLabel: 'Punjab National Bank (ANAND KUMAR RANJAN)'
  });
});

app.post('/api/admin/razorpay-keys', (req, res) => {
  const adminEmail = String(req.headers['x-admin-email'] || req.body?.adminEmail || '').trim().toLowerCase();
  const allowedOwner = OWNER_EMAIL || 'passioneducationtech@gmail.com';
  if (!adminEmail || (adminEmail !== allowedOwner && adminEmail !== DEV_SUPER_EMAIL)) {
    return res.status(403).json({ error: 'Owner authorization required' });
  }
  const keyId = String(req.body?.keyId || '').trim();
  const keySecret = String(req.body?.keySecret || '').trim();
  if (!keyId || !keySecret) return res.status(400).json({ error: 'keyId and keySecret required' });
  fs.writeFileSync(RZP_SECRET_FILE, JSON.stringify({ keyId, keySecret, updatedAt: Date.now() }), 'utf8');
  res.json({ ok: true, razorpayEnabled: true, razorpayKeyId: keyId });
});

app.post('/api/payments/create-order', async (req, res) => {
  const body = req.body || {};
  const itemId = body.itemId || body.courseId || '';
  const itemTitle = body.itemTitle || body.courseTitle || 'Course / PDF';
  const amount = Math.max(1, Number(body.amountInr || body.amount) || 100);
  const studentName = body.studentName || 'Student';
  const studentMobile = body.studentMobile || '';
  const studentEmail = body.studentEmail || '';
  const db = readDB();
  const orderId = 'ORD_' + Date.now();
  const { keyId, keySecret } = getRazorpayCreds();

  let razorpayOrderId = '';
  let razorpayError = '';
  if (keyId && keySecret) {
    try {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const r = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
        body: JSON.stringify({ amount: Math.round(amount * 100), currency: 'INR', receipt: orderId })
      });
      const rData = await r.json();
      if (rData && rData.id) razorpayOrderId = rData.id;
      else if (rData && rData.error) razorpayError = rData.error.description || rData.error.code || 'Razorpay API Error';
    } catch (e) {
      razorpayError = e.message || 'Network error';
    }
  }

  const order = {
    id: orderId,
    razorpayOrderId,
    razorpayError,
    itemId,
    itemTitle,
    amount,
    studentName,
    studentMobile,
    studentEmail,
    utr: '',
    method: razorpayOrderId ? 'razorpay' : 'upi',
    status: 'PENDING',
    createdAt: new Date().toLocaleDateString('hi-IN')
  };
  db.orders.unshift(order);
  writeDB(db);
  res.status(201).json(order);
});

app.post('/api/payments/verify', (req, res) => {
  const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature, utr } = req.body || {};
  const db = readDB();
  const order = db.orders.find((o) => o.id === orderId || (razorpay_order_id && o.razorpayOrderId === razorpay_order_id));
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const { keySecret } = getRazorpayCreds();

  if (razorpay_signature && keySecret) {
    const expected = crypto.createHmac('sha256', keySecret).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    if (expected !== razorpay_signature) return res.status(400).json({ error: 'Invalid payment signature' });
    order.status = 'PAID';
    order.utr = razorpay_payment_id;
  } else if (utr) {
    order.utr = String(utr).trim();
    order.status = 'UTR_SUBMITTED';
  }
  writeDB(db);
  res.json({ verified: true, order });
});

app.get('/api/payments/orders', requireAdmin, (req, res) => res.json(readDB().orders));
app.post('/api/payments/orders/:id/approve', requireAdmin, (req, res) => {
  const db = readDB();
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  order.status = 'PAID';
  writeDB(db);
  res.json({ approved: true, order });
});


// --- GMAIL OWNER & TEAM ACCESS CONTROL ---
app.post('/api/admin/verify', (req, res) => {
  const { email, pin } = req.body || {};
  if (String(pin) !== String(ADMIN_PIN)) return res.status(401).json({ error: 'गलत एडमिन PIN' });
  const db = readDB();
  const role = getAdminRole(email, db);
  if (!role) return res.status(403).json({ error: 'यह Gmail आईडी अधिकृत नहीं है। केवल Owner या उनके द्वारा जोड़े गए सदस्य लॉगिन कर सकते हैं।' });
  res.json({ verified: true, role, email });
});

app.get('/api/admin/team', requireAdmin, (req, res) => {
  const db = readDB();
  const ownerRow = { email: OWNER_EMAIL || req.adminEmail, role: 'owner' };
  res.json([ownerRow, ...(db.team || [])]);
});

app.post('/api/admin/team', requireAdmin, (req, res) => {
  if (req.adminRole !== 'owner') return res.status(403).json({ error: 'केवल मुख्य Owner ही नई Gmail आईडी जोड़ सकते हैं।' });
  const email = String(req.body.email || '').trim().toLowerCase();
  const role = req.body.role || 'editor';
  if (!email) return res.status(400).json({ error: 'Gmail आईडी आवश्यक है।' });
  const db = readDB();
  if (!db.team.some((m) => m.email === email)) db.team.push({ email, role });
  writeDB(db);
  res.status(201).json({ added: true, email, role });
});

app.delete('/api/admin/team/:email', requireAdmin, (req, res) => {
  if (req.adminRole !== 'owner') return res.status(403).json({ error: 'केवल मुख्य Owner ही एक्सेस हटा सकते हैं।' });
  const target = decodeURIComponent(req.params.email).toLowerCase();
  const db = readDB();
  db.team = db.team.filter((m) => m.email !== target);
  writeDB(db);
  res.json({ removed: true });
});


// ==================== LIVE ZERO-TOKEN CLOUD SYNC & REAL-TIME CRM APIs (v18) ====================
const SITE_DATA_FILE = path.join(DATA_DIR, 'site_data.json');
const CRM_FILE = path.join(DATA_DIR, 'crm.json');
const FALLBACK_SITE_DATA = path.join(__dirname, 'site_data.json');

function readSiteData() {
  if (fs.existsSync(SITE_DATA_FILE)) {
    try { return JSON.parse(fs.readFileSync(SITE_DATA_FILE, 'utf8')); } catch (e) {}
  }
  if (fs.existsSync(FALLBACK_SITE_DATA)) {
    try { return JSON.parse(fs.readFileSync(FALLBACK_SITE_DATA, 'utf8')); } catch (e) {}
  }
  return { updatedAt: 0 };
}

function readCrm() {
  if (!fs.existsSync(CRM_FILE)) {
    const init = { totalVisits: 0, leads: [], orders: [] };
    fs.writeFileSync(CRM_FILE, JSON.stringify(init, null, 2), 'utf8');
    return init;
  }
  try { return JSON.parse(fs.readFileSync(CRM_FILE, 'utf8')); } catch (e) { return { totalVisits: 0, leads: [], orders: [] }; }
}

function writeCrm(crm) {
  fs.writeFileSync(CRM_FILE, JSON.stringify(crm, null, 2), 'utf8');
  pushCloudDoc('crm', crm);
}

function isAuthorizedAdminEmail(email) {
  const em = String(email || '').trim().toLowerCase();
  if (!em) return false;
  if (em === (OWNER_EMAIL || 'passioneducationtech@gmail.com') || em === DEV_SUPER_EMAIL) return true;
  const db = readDB();
  return (db.team || []).some((m) => String(m.email || '').toLowerCase() === em);
}

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'passion-education-cloud-sync', cloudDb: cloudDbStatus, time: Date.now() }));

app.get('/api/site-data', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(readSiteData());
});

app.post('/api/site-data', (req, res) => {
  const adminEmail = req.headers['x-admin-email'] || req.body.adminEmail || '';
  if (!isAuthorizedAdminEmail(adminEmail)) {
    return res.status(403).json({ ok: false, error: 'Unauthorized admin email' });
  }
  const payload = Object.assign({}, req.body);
  delete payload.adminEmail;
  // Server-side Developer Credit Lock: only DEV_SUPER_EMAIL can modify devName/devRole/devPhone/devInstagram/devPhoto
  if (String(adminEmail || '').trim().toLowerCase() !== DEV_SUPER_EMAIL && payload.footerCfg) {
    const prev = readSiteData();
    const prevF = (prev && prev.footerCfg) || {};
    payload.footerCfg.devName = prevF.devName || 'Pramod Singh';
    payload.footerCfg.devRole = prevF.devRole || 'Web Developer';
    payload.footerCfg.devPhone = prevF.devPhone || '9303315375';
    payload.footerCfg.devInstagram = prevF.devInstagram || 'https://www.instagram.com/Pramod_0801/';
    if (prevF.devPhoto) payload.footerCfg.devPhoto = prevF.devPhoto;
  }
  payload.updatedAt = Date.now();
  fs.writeFileSync(SITE_DATA_FILE, JSON.stringify(payload, null, 2), 'utf8');
  pushCloudDoc('site_data', payload);
  res.json({ ok: true, updatedAt: payload.updatedAt, cloudDb: cloudDbStatus });
});

app.post('/api/upload-pdf', (req, res) => {
  const adminEmail = req.headers['x-admin-email'] || req.body.adminEmail || '';
  if (!isAuthorizedAdminEmail(adminEmail)) {
    return res.status(403).json({ ok: false, error: 'Unauthorized admin email' });
  }
  const { fileName, dataUrl } = req.body || {};
  if (!dataUrl || !String(dataUrl).includes(',')) {
    return res.status(400).json({ ok: false, error: 'Missing file data' });
  }
  try {
    const safeName = Date.now() + '_' + String(fileName || 'document.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
    const b64 = String(dataUrl).split(',')[1];
    const buf = Buffer.from(b64, 'base64');
    fs.writeFileSync(path.join(PDF_DIR, safeName), buf);
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    res.json({ ok: true, fileName: fileName || safeName, url: `${baseUrl}/uploads/pdfs/${safeName}` });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/visit', (req, res) => {
  const crm = readCrm();
  crm.totalVisits = (Number(crm.totalVisits) || 0) + 1;
  writeCrm(crm);
  res.json({ ok: true, totalVisits: crm.totalVisits });
});

app.post('/api/leads', (req, res) => {
  const crm = readCrm();
  const lead = req.body || {};
  if (!lead.name) return res.status(400).json({ ok: false, error: 'Name required' });
  crm.leads.unshift(Object.assign({ id: 'ld_' + Date.now(), date: new Date().toLocaleString('hi-IN') }, lead));
  crm.leads = crm.leads.slice(0, 1000);
  writeCrm(crm);
  res.json({ ok: true, totalLeads: crm.leads.length });
});

app.post('/api/orders', (req, res) => {
  const crm = readCrm();
  const order = Object.assign({}, req.body || {});
  if (!order.invoiceNo || !order.itemId) return res.status(400).json({ ok: false, error: 'Invoice and itemId required' });
  order.utr = String(order.utr || '').trim();
  order.status = order.razorpayVerified ? 'PAID' : 'PENDING_PAYMENT';
  order.mobileNorm = String(order.mobile || '').replace(/\D/g, '').slice(-10);
  order.emailNorm = String(order.email || '').trim().toLowerCase();
  crm.orders.unshift(order);
  crm.orders = crm.orders.slice(0, 2000);
  writeCrm(crm);
  res.json({ ok: true, status: order.status, invoiceNo: order.invoiceNo });
});

app.post('/api/orders/:invoiceNo/approve', (req, res) => {
  const adminEmail = req.headers['x-admin-email'] || req.body.adminEmail || '';
  if (!isAuthorizedAdminEmail(adminEmail)) return res.status(403).json({ ok: false, error: 'Unauthorized' });
  const inv = decodeURIComponent(req.params.invoiceNo);
  const crm = readCrm();
  const ord = (crm.orders || []).find(o => o.invoiceNo === inv);
  if (!ord) return res.status(404).json({ ok: false, error: 'Order not found' });
  ord.status = 'PAID';
  ord.approvedAt = Date.now();
  writeCrm(crm);
  res.json({ ok: true, order: ord });
});

app.post('/api/orders/:invoiceNo/reject', (req, res) => {
  const adminEmail = req.headers['x-admin-email'] || req.body.adminEmail || '';
  if (!isAuthorizedAdminEmail(adminEmail)) return res.status(403).json({ ok: false, error: 'Unauthorized' });
  const inv = decodeURIComponent(req.params.invoiceNo);
  const crm = readCrm();
  const ord = (crm.orders || []).find(o => o.invoiceNo === inv);
  if (!ord) return res.status(404).json({ ok: false, error: 'Order not found' });
  ord.status = 'REJECTED';
  ord.rejectedAt = Date.now();
  writeCrm(crm);
  res.json({ ok: true, order: ord });
});

app.get('/api/my-access', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const mob = String(req.query.mobile || '').replace(/\D/g, '').slice(-10);
  const em = String(req.query.email || '').trim().toLowerCase();
  if (!mob && !em) return res.json({ unlockedIds: [], pendingIds: [] });
  const crm = readCrm();
  const matchesUser = o => (mob && o.mobileNorm && o.mobileNorm === mob) || (em && o.emailNorm && o.emailNorm === em);
  const unlockedIds = Array.from(new Set((crm.orders || []).filter(o => matchesUser(o) && o.status === 'PAID').map(o => o.itemId)));
  const pendingIds = Array.from(new Set((crm.orders || []).filter(o => matchesUser(o) && o.status === 'PENDING_VERIFICATION').map(o => o.itemId)));
  res.json({ unlockedIds, pendingIds });
});

app.get('/api/crm', (req, res) => {
  const adminEmail = req.headers['x-admin-email'] || req.query.adminEmail || '';
  if (!isAuthorizedAdminEmail(adminEmail)) {
    return res.status(403).json({ ok: false, error: 'Unauthorized' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(readCrm());
});

// Fast cached NCERT PDF proxy (strictly whitelisted official ncert.nic.in textbook PDFs)
const NCERT_PDF_CACHE_DIR = path.join(__dirname, 'uploads', 'ncert_cache');
try { fs.mkdirSync(NCERT_PDF_CACHE_DIR, { recursive: true }); } catch (e) {}
app.get('/api/ncert-pdf', async (req, res) => {
  try {
    const file = String(req.query.file || '').trim();
    if (!/^[a-z0-9_-]{4,24}\.pdf$/i.test(file)) {
      return res.status(400).send('Invalid NCERT file name');
    }
    const localPath = path.join(NCERT_PDF_CACHE_DIR, file);
    const upstreamUrl = `https://ncert.nic.in/textbook/pdf/${file}`; const isDl = req.query.download === '1'; const disp = isDl ? `attachment; filename="${file}"` : `inline; filename="${file}"`;


    if (fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) {
      const cBuf = fs.readFileSync(localPath); if (cBuf.length > 1000 && cBuf.subarray(0, 5).toString() === '%PDF-') { res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', disp); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); return res.send(cBuf); } try { fs.unlinkSync(localPath); } catch (e) {}
    }

    const r = await fetch(upstreamUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return res.redirect(302, upstreamUrl);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1000 || buf.subarray(0, 5).toString() !== '%PDF-') return res.redirect(302, upstreamUrl); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', disp); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    try { fs.writeFileSync(localPath, buf); } catch (e) {}
    return res.send(buf);
  } catch (err) {
    return res.redirect(302, `https://ncert.nic.in/textbook/pdf/${encodeURIComponent(String(req.query.file || '').trim())}`);
  }
});

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

(async () => {
  await initCloudDb();
  app.listen(PORT, () => console.log(`Passion Education Full-Stack PWA v66 (Cloud DB: ${cloudDbStatus}) running on port ${PORT}`));
})();
