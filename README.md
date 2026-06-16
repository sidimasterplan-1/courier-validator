# Courier Invoice Validator

AI-powered tool to validate courier invoices against WMS transactions, apply client markups, and generate invoices.

---

## Deploy to Vercel (15 minutes, free to start)

### Step 1 — Install tools (one time only)
You need Node.js installed. Download from https://nodejs.org (choose LTS version).

### Step 2 — Set up the project locally
Open Terminal (Mac) or Command Prompt (Windows) and run:

```bash
cd courier-validator
npm install
```

### Step 3 — Test it locally (optional but recommended)
```bash
# Create your local environment file
cp .env.example .env.local

# Open .env.local in any text editor and replace the placeholder:
# ANTHROPIC_API_KEY=sk-ant-your-actual-key-here

# Run the app
npm run dev
```
Open http://localhost:3000 in your browser to test.

### Step 4 — Push to GitHub
1. Create a free account at https://github.com
2. Create a new repository called `courier-validator`
3. In Terminal, run:
```bash
git init
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/YOUR_USERNAME/courier-validator.git
git push -u origin main
```

### Step 5 — Deploy on Vercel
1. Go to https://vercel.com and sign up (free) — use your GitHub account
2. Click **"Add New Project"**
3. Select your `courier-validator` repository
4. Before clicking Deploy, click **"Environment Variables"** and add:
   - Name: `ANTHROPIC_API_KEY`
   - Value: `sk-ant-your-actual-key-here`
5. Click **Deploy**

That's it — Vercel gives you a URL like `https://courier-validator.vercel.app`

---

## Costs

| Service | Cost |
|---------|------|
| Vercel hosting | Free (up to 100GB/month) |
| Anthropic API | ~$0.01–0.05 per invoice processed |
| Custom domain (optional) | ~$12/year |

---

## How to get your Anthropic API key
1. Go to https://console.anthropic.com
2. Sign up / log in
3. Click **API Keys** → **Create Key**
4. Copy the key (starts with `sk-ant-`)
5. Paste it into Vercel's environment variables

---

## Security notes
- Your API key is **never** sent to the browser — it stays on Vercel's server
- The `.gitignore` prevents your `.env.local` file from being uploaded to GitHub
- Only you (via Vercel dashboard) can see the API key

---

## Adding or changing clients
Currently clients are managed in the app UI each session. To make them persistent, contact your developer to add a simple database (Vercel KV — free tier available).
