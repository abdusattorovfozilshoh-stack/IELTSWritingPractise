require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── JSON File Database (Asynchronous) ────────────────────────────────────────
const DB_PATH = path.join(__dirname, 'ielts-data.json');
const fsPromises = fs.promises;

async function loadDB() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const content = await fsPromises.readFile(DB_PATH, 'utf-8');
      const db = JSON.parse(content);
      db.users = db.users || [];
      db.sessions = db.sessions || [];
      db.time_extensions = db.time_extensions || [];
      return db;
    }
  } catch (e) {
    console.error('Error loading DB:', e.message);
  }
  return { users: [], sessions: [], time_extensions: [] };
}

async function saveDB(data) {
  try {
    await fsPromises.writeFile(DB_PATH, JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) {
    console.error('Error saving DB:', e.message);
  }
}

// Helper to authenticate user from Header
function getAuthenticatedUser(req, db) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const userId = authHeader.split(' ')[1];
  return db.users?.find(u => u.id === userId) || null;
}

// ── Authentication APIs ───────────────────────────────────────────────────────

// Get Client config (to tell frontend what clientId to use)
app.get('/api/config', (req, res) => {
  const isMock = !process.env.GOOGLE_CLIENT_ID || 
                 process.env.GOOGLE_CLIENT_ID.includes('your_google_client_id');
  res.json({
    success: true,
    googleClientId: isMock ? null : process.env.GOOGLE_CLIENT_ID,
    mockEnabled: true // Always support mock mode as fallback
  });
});

// Auth / Register with Google (or Mock)
app.post('/api/auth/google', async (req, res) => {
  const { credential, mockUser } = req.body;
  const db = await loadDB();
  let googleUser = null;

  try {
    if (mockUser) {
      // Mock mode
      googleUser = {
        id: mockUser.id || 'mock_' + crypto.randomBytes(4).toString('hex'),
        email: mockUser.email || 'mock.user@example.com',
        first_name: mockUser.first_name || '',
        last_name: mockUser.last_name || '',
        picture: mockUser.picture || 'https://www.gravatar.com/avatar/00000000000000000000000000000000?d=mp&f=y'
      };
    } else if (credential) {
      // Real Google verification
      const verifyRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${credential}`);
      if (!verifyRes.ok) {
        throw new Error('Google token verification failed');
      }
      const payload = await verifyRes.json();
      
      googleUser = {
        id: payload.sub,
        email: payload.email,
        first_name: payload.given_name || '',
        last_name: payload.family_name || '',
        picture: payload.picture || ''
      };
    } else {
      return res.status(400).json({ success: false, error: 'Missing credential payload' });
    }

    // Check if user exists in DB
    let user = db.users.find(u => u.id === googleUser.id);
    let isNewUser = false;

    if (!user) {
      user = {
        id: googleUser.id,
        email: googleUser.email,
        first_name: googleUser.first_name,
        last_name: googleUser.last_name,
        picture: googleUser.picture,
        created_at: new Date().toISOString()
      };
      db.users.push(user);
      isNewUser = true;

      // Migrate existing sessions that don't have a userId to this first registered user
      let migratedCount = 0;
      db.sessions.forEach(s => {
        if (!s.userId) {
          s.userId = user.id;
          migratedCount++;
        }
      });
      if (migratedCount > 0) {
        console.log(`Migrated ${migratedCount} orphan sessions to user ${user.email}`);
      }

      await saveDB(db);
    }

    // Always ask new users to confirm their name for IELTS reports
    const needsSetup = isNewUser || !user.first_name || !user.last_name;

    res.json({
      success: true,
      data: {
        user,
        needsProfileSetup: needsSetup
      }
    });

  } catch (err) {
    console.error("Auth error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Profile
app.post('/api/users/profile', async (req, res) => {
  const { first_name, last_name } = req.body;
  if (!first_name || !last_name) {
    return res.status(400).json({ success: false, error: 'First name and Last name are required' });
  }

  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  user.first_name = first_name.trim();
  user.last_name = last_name.trim();

  await saveDB(db);

  res.json({ success: true, data: { user } });
});

// ── Sessions API ──────────────────────────────────────────────────────────────

// Create new session
app.post('/api/sessions', async (req, res) => {
  const { t1_prompt, t2_prompt, minutes } = req.body;
  if (!t1_prompt || !t2_prompt || !minutes) {
    return res.status(400).json({ success: false, error: 'Missing required fields' });
  }
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = {
    id: crypto.randomUUID(),
    userId: user.id, // Linked!
    t1_prompt,
    t2_prompt,
    t1_essay: '',
    t2_essay: '',
    t1_words: 0,
    t2_words: 0,
    minutes,
    timed_out: 0,
    overall_band: null,
    t1_band: null,
    t2_band: null,
    result_json: null,
    status: 'in_progress',
    created_at: new Date().toISOString(),
    completed_at: null
  };
  db.sessions.push(session);
  await saveDB(db);
  res.status(201).json({ success: true, data: { id: session.id } });
});

// Get session
app.get('/api/sessions/:id', async (req, res) => {
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
  const extensions = db.time_extensions.filter(e => e.session_id === session.id);
  res.json({ success: true, data: { ...session, extensions } });
});

// Get all sessions (history)
app.get('/api/sessions', async (req, res) => {
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const sessions = db.sessions
    .filter(s => s.userId === user.id)
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
    .slice(0, 50)
    .map(({ id, t1_prompt, t2_prompt, minutes, overall_band, t1_band, t2_band, status, created_at, completed_at, t1_words, t2_words }) => ({
      id, t1_prompt, t2_prompt, minutes, overall_band, t1_band, t2_band, status, created_at, completed_at, t1_words, t2_words
    }));
  res.json({ success: true, data: sessions });
});

// Add time extension
app.post('/api/sessions/:id/extend-time', async (req, res) => {
  const { minutes = 20 } = req.body;
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });
  if (session.status !== 'in_progress') {
    return res.status(400).json({ success: false, error: 'Session is not in progress' });
  }
  db.time_extensions.push({
    id: db.time_extensions.length + 1,
    session_id: session.id,
    minutes_added: minutes,
    added_at: new Date().toISOString()
  });
  session.minutes += minutes;
  await saveDB(db);
  res.json({ success: true, data: { added: minutes, total_minutes: session.minutes } });
});

// Save result (Direct fallback - evaluation endpoint is preferred)
app.post('/api/sessions/:id/result', async (req, res) => {
  const { t1_essay, t2_essay, t1_words, t2_words, timed_out, result } = req.body;
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

  session.t1_essay = t1_essay || '';
  session.t2_essay = t2_essay || '';
  session.t1_words = t1_words || 0;
  session.t2_words = t2_words || 0;
  session.timed_out = timed_out ? 1 : 0;
  session.overall_band = result?.overall_band ?? null;
  session.t1_band = result?.task1?.band ?? null;
  session.t2_band = result?.task2?.band ?? null;
  session.result_json = JSON.stringify(result);
  session.status = 'completed';
  session.completed_at = new Date().toISOString();

  await saveDB(db);
  res.json({ success: true });
});

// Abandon session
app.patch('/api/sessions/:id/abandon', async (req, res) => {
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (session) {
    session.status = 'abandoned';
    await saveDB(db);
  }
  res.json({ success: true });
});

// Delete session
app.delete('/api/sessions/:id', async (req, res) => {
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

  db.sessions = db.sessions.filter(s => s.id !== req.params.id);
  db.time_extensions = db.time_extensions.filter(e => e.session_id !== req.params.id);
  await saveDB(db);
  res.json({ success: true });
});

// Stats
app.get('/api/stats', async (req, res) => {
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const completed = db.sessions.filter(s => s.status === 'completed' && s.userId === user.id);
  const total = completed.length;
  const bandsWithValues = completed.filter(s => s.overall_band !== null);
  const avgBand = bandsWithValues.length > 0
    ? Math.round(bandsWithValues.reduce((sum, s) => sum + s.overall_band, 0) / bandsWithValues.length * 10) / 10
    : null;
  const best = bandsWithValues.length > 0
    ? Math.max(...bandsWithValues.map(s => s.overall_band))
    : null;
  const totalMins = completed.reduce((sum, s) => sum + (s.minutes || 0), 0);
  res.json({ success: true, data: { total, avgBand, best, totalMins } });
});

// ── AI Evaluation API ────────────────────────────────────────────────────────
app.post('/api/sessions/:id/evaluate', async (req, res) => {
  const { t1_essay, t2_essay, t1_words, t2_words, timed_out, imageBase64, imageMediaType } = req.body;
  const db = await loadDB();
  const user = getAuthenticatedUser(req, db);
  if (!user) return res.status(401).json({ success: false, error: 'Unauthorized' });

  const session = db.sessions.find(s => s.id === req.params.id && s.userId === user.id);
  if (!session) return res.status(404).json({ success: false, error: 'Session not found' });

  // System Prompt matching standard official descriptors
  const systemPrompt = `You are a certified, strict, professional IELTS Writing examiner. Evaluate the candidate's Task 1 and Task 2 responses exactly as official IELTS examiners do, using the official IELTS Writing band descriptors. Be rigorous and realistic, not generous. Penalise under-length responses, off-topic content, poor paragraphing, repetitive vocabulary, weak grammar control, and unnatural memorised phrases.

Respond ONLY with valid JSON, no markdown fences, no preamble, matching exactly this schema:
{
  "overall_band": number,
  "task1": {
    "band": number,
    "criteria": [
      {"name": "Task Achievement", "band": number, "comment": string},
      {"name": "Coherence and Cohesion", "band": number, "comment": string},
      {"name": "Lexical Resource", "band": number, "comment": string},
      {"name": "Grammatical Range and Accuracy", "band": number, "comment": string}
    ],
    "strengths": string,
    "improvements": string,
    "errors": [{"original": string, "correction": string, "explanation": string}]
  },
  "task2": {
    "band": number,
    "criteria": [
      {"name": "Task Response", "band": number, "comment": string},
      {"name": "Coherence and Cohesion", "band": number, "comment": string},
      {"name": "Lexical Resource", "band": number, "comment": string},
      {"name": "Grammatical Range and Accuracy", "band": number, "comment": string}
    ],
    "strengths": string,
    "improvements": string,
    "errors": [{"original": string, "correction": string, "explanation": string}]
  }
}
overall_band follows real IELTS weighting: Task 2 counts twice as much as Task 1. Round to nearest 0.5.
All comments, strengths, improvements, and error explanations must be written in Uzbek. The "original" and "correction" fields stay in English. Find 4–8 concrete errors per task from the actual text. If a task essay is empty, give band 0 with a comment in Uzbek. Keep JSON compact and valid.`;

  let userMsg = `Time limit: ${session.minutes} minutes for both tasks${timed_out ? ' (time ran out)' : ''}.\n\n`;
  userMsg += `TASK 1 PROMPT:\n${session.t1_prompt}\n\nTASK 1 RESPONSE (${t1_words} words):\n${t1_essay || '(not written)'}\n\n`;
  userMsg += `TASK 2 PROMPT:\n${session.t2_prompt}\n\nTASK 2 RESPONSE (${t2_words} words):\n${t2_essay || '(not written)'}`;

  let resultJson = null;

  try {
    if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here') {
      // Use Google Gemini API (gemini-2.5-flash)
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;
      
      const parts = [];
      if (imageBase64 && imageMediaType) {
        parts.push({
          inlineData: {
            mimeType: imageMediaType,
            data: imageBase64
          }
        });
        parts.push({
          text: userMsg + '\n\nThe image above is the actual chart/graph/table/diagram for Task 1. Judge Task Achievement based on how accurately the candidate described THIS image.'
        });
      } else {
        parts.push({ text: userMsg });
      }

      const body = {
        contents: [{ parts }],
        systemInstruction: {
          parts: [{ text: systemPrompt }]
        },
        generationConfig: {
          responseMimeType: "application/json"
        }
      };

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini API error: ${response.status} - ${errorText}`);
      }

      const data = await response.json();
      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) throw new Error("Empty response from Gemini API");
      resultJson = JSON.parse(rawText.trim());

    } else if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY !== 'your_anthropic_api_key_here') {
      // Use Anthropic Claude API
      const url = 'https://api.anthropic.com/v1/messages';
      const msgContent = (imageBase64 && imageMediaType)
        ? [
            { type: 'image', source: { type: 'base64', media_type: imageMediaType, data: imageBase64 } },
            { type: 'text', text: userMsg + '\n\nThe image above is the actual chart/graph/table/diagram for Task 1. Judge Task Achievement based on how accurately the candidate described THIS image.' }
          ]
        : userMsg;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: 'claude-3-5-sonnet-latest',
          max_tokens: 3000,
          system: systemPrompt,
          messages: [{ role: 'user', content: msgContent }]
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Anthropic API error: ${response.status} - ${errorText}`);
      }

      const data = await response.json();
      const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
      resultJson = JSON.parse(text.replace(/```json|```/g, '').trim());
    } else {
      // Return a highly realistic MOCK evaluation if no API key is provided
      console.log("No API key provided. Returning mock evaluation data.");
      resultJson = {
        overall_band: 6.5,
        task1: {
          band: 6.0,
          criteria: [
            { "name": "Task Achievement", "band": 6.0, "comment": "Grafikdagi yoki rasmdagi ma'lumotlar asosan yoritilgan, ammo ba'zi muhim nuqtalar e'tibordan chetda qolgan." },
            { "name": "Coherence and Cohesion", "band": 6.0, "comment": "Matn qismlarga yaxshi ajratilgan, lekin bog'lovchilar (therefore, however kabi) ba'zida sun'iydek tuyuladi yoki takrorlangan." },
            { "name": "Lexical Resource", "band": 6.5, "comment": "So'z boyligingiz qoniqarli, lekin yanada aniqroq akademik atamalardan foydalansangiz yaxshi bo'lardi." },
            { "name": "Grammatical Range and Accuracy", "band": 6.0, "comment": "Sizda asosan oddiy gaplar to'g'ri yozilgan, ammo murakkabroq qoidalarda kichik xatolar mavjud." }
          ],
          strengths: "Asosiy fikrni tushuntirish va ma'lumotlarni ketma-ketlikda yozish yaxshi chiqqan.",
          improvements: "Murakkabroq gap tuzilishini (masalan, Relative Clauses yoki Conditionals) ko'proq mashq qiling.",
          errors: [
            { "original": "The graph are showing...", "correction": "The graph shows...", "explanation": "'Graph' birlikdagi ot bo'lganligi sababli fe'lga '-s' qo'shilishi kerak." },
            { "original": "...in the 1999.", "correction": "...in 1999.", "explanation": "Yillar oldidan 'the' artikli ishlatilmaydi." }
          ]
        },
        task2: {
          band: 7.0,
          criteria: [
            { "name": "Task Response", "band": 7.0, "comment": "Savolga to'liq javob berilgan va ikkala tomon ham qamrab olingan. Argumentlar mantiqiy." },
            { "name": "Coherence and Cohesion", "band": 7.0, "comment": "Abzatslar mantiqiy bog'langan va o'qish uchun juda qulay tuzilishga ega." },
            { "name": "Lexical Resource", "band": 7.0, "comment": "So'z boyligi ancha yaxshi. Synonyms (sinonimlar) to'g'ri va o'rinli qo'llanilgan." },
            { "name": "Grammatical Range and Accuracy", "band": 6.5, "comment": "Grammatika umuman olganda xatosiz, lekin gaplarni yanada murakkablashtirish mumkin edi." }
          ],
          strengths: "Mavzuni tushunish va argumentlarni mantiqiy isbotlash qobiliyatingiz juda kuchli.",
          improvements: "Xulosa (Conclusion) qismini biroz kengroq yozib, yuqoridagi fikrlarni yanada yaxshiroq umumlashtiring.",
          errors: [
            { "original": "People thinks that...", "correction": "People think that...", "explanation": "'People' ko'plikdagi ot hisoblanadi, shuning uchun fe'l oddiy holatda qoladi." },
            { "original": "This is a big problem.", "correction": "This presents a significant issue.", "explanation": "IELTS Academic yozishmasida 'big' yoki 'bad' kabi oddiy so'zlar o'rniga rasmiy (formal) so'zlar ishlatganingiz ma'qul." }
          ]
        }
      };
    }

    // Save result to DB
    session.t1_essay = t1_essay || '';
    session.t2_essay = t2_essay || '';
    session.t1_words = t1_words || 0;
    session.t2_words = t2_words || 0;
    session.timed_out = timed_out ? 1 : 0;
    session.overall_band = resultJson.overall_band ?? null;
    session.t1_band = resultJson.task1?.band ?? null;
    session.t2_band = resultJson.task2?.band ?? null;
    session.result_json = JSON.stringify(resultJson);
    session.status = 'completed';
    session.completed_at = new Date().toISOString();

    await saveDB(db);

    res.json({ success: true, data: resultJson });
  } catch (err) {
    console.error("Evaluation error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('*', (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`IELTS Writing Practice running at http://localhost:${PORT}`));
