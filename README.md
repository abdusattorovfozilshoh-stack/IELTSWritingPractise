# IELTS Writing Practice — Professional App

A full-stack IELTS Writing Practice application with AI-powered scoring, session history, and time tracking.

## Project Structure

```
ielts-practice/
├── server.js              # Express backend (API + static serving)
├── package.json
├── ielts.db               # SQLite database (auto-created on first run)
├── public/
│   ├── index.html         # Main frontend (multi-screen SPA)
│   ├── css/
│   │   └── style.css      # All styles
│   └── js/
│       ├── topics.js      # IELTS topic banks
│       └── app.js         # App logic (setup, writing, evaluation, history)
```

## Features

- **Task 1 & Task 2** — write your own prompt OR get a random topic
- **Image upload** — upload charts/graphs for Task 1 (drag & drop)
- **+20 min button** — add extra time any time during the session
- **AI scoring** — Claude grades both tasks using official IELTS band descriptors
- **Detailed feedback** — criteria scores, strengths, improvements, error corrections (in Uzbek)
- **Session history** — all completed sessions saved to SQLite with stats
- **Fully in English** — clean, professional UI

## Setup & Run

### Requirements
- Node.js 18+

### Install
```bash
cd ielts-practice
npm install
```

### Start
```bash
npm start
# → http://localhost:3000
```

### Development (auto-restart)
```bash
npm run dev
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| POST | /api/sessions | Create new session |
| GET | /api/sessions | List all sessions |
| GET | /api/sessions/:id | Get session details |
| POST | /api/sessions/:id/extend-time | Add +20 min |
| POST | /api/sessions/:id/result | Save result |
| PATCH | /api/sessions/:id/abandon | Mark as abandoned |
| DELETE | /api/sessions/:id | Delete session |
| GET | /api/stats | Overall statistics |
