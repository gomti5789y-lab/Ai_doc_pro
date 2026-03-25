const express = require('express');
const multer = require('multer');
const Tesseract = require('tesseract.js');
const pdf = require('pdf-parse');
const OpenAI = require('openai');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const mongoose = require('mongoose');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: "*" }
});

// Middleware
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static('uploads'));

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/document-voice-ai', {
  useNewUrlParser: true,
  useUnifiedTopology: true
});

// User Schema
const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true }
});

const User = mongoose.model('User', userSchema);

// Document Schema
const docSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  filename: String,
  text: String,
  summary: String,
  audioUrl: String,
  createdAt: { type: Date, default: Date.now }
});

const Document = mongoose.model('Document', docSchema);

// OpenAI Setup
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Multer Setup
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

// Auth Middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  
  if (!token) return res.status(401).json({ error: 'Access token required' });
  
  jwt.verify(token, process.env.JWT_SECRET || 'your-secret-key', (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

// Routes

// Register
app.post('/api/register', async (req, res) => {
  try {
    const { username, email, password } = req.body;
    const hashedPassword = await bcrypt.hash(password, 10);
    
    const user = new User({ username, email, password: hashedPassword });
    await user.save();
    
    const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET || 'your-secret-key');
    res.json({ token, user: { id: user._id, username, email } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Login
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = await User.findOne({ email });
    
    if (!user || !await bcrypt.compare(password, user.password)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    
    const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET || 'your-secret-key');
    res.json({ token, user: { id: user._id, username: user.username, email } });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Upload Document
app.post('/api/upload', authenticateToken, upload.single('document'), async (req, res) => {
  try {
    io.to(req.user.userId).emit('upload-progress', { progress: 10, message: 'Extracting text...' });
    
    let text = '';
    
    // PDF Processing
    if (req.file.mimetype === 'application/pdf') {
      const dataBuffer = req.file.buffer;
      const data = await pdf(dataBuffer);
      text = data.text;
    } 
    // Image Processing
    else {
      const { data: { text: extractedText } } = await Tesseract.recognize(req.file.path, 'eng', {
        logger: m => io.to(req.user.userId).emit('upload-progress', m)
      });
      text = extractedText;
    }
    
    io.to(req.user.userId).emit('upload-progress', { progress: 70, message: 'Generating summary...' });
    
    // Generate Summary
    let summary = '';
    try {
      const completion = await openai.chat.completions.create({
        model: "gpt-3.5-turbo",
        messages: [{ role: "user", content: `Summarize this document in Hindi: ${text.slice(0, 4000)}` }]
      });
      summary = completion.choices[0].message.content;
    } catch (error) {
      summary = 'Summary generation failed. Please try again.';
    }
    
    // Save Document
    const document = new Document({
      userId: req.user.userId,
      filename: req.file.originalname,
      text,
      summary,
      audioUrl: `/uploads/${req.file.filename}.mp3`
    });
    await document.save();
    
    io.to(req.user.userId).emit('upload-progress', { progress: 100, message: 'Complete!' });
    res.json({ 
      success: true, 
      documentId: document._id,
      filename: document.filename,
      text,
      summary,
      audioUrl: document.audioUrl 
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get User Documents
app.get('/api/documents', authenticateToken, async (req, res) => {
  const documents = await Document.find({ userId: req.user.userId }).sort({ createdAt: -1 });
  res.json(documents);
});

// Socket.IO Connection
io.on('connection', (socket) => {
  socket.on('join', (userId) => {
    socket.join(userId);
  });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});