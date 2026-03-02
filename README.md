# Strava Coach

Weekly AI training planner powered by your Strava data.

## Setup

### 1. Install dependencies
```bash
npm install
```

### 2. Configure Strava credentials

Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

Edit `.env` and fill in your credentials:
```
STRAVA_CLIENT_ID=your_client_id_here
STRAVA_CLIENT_SECRET=your_client_secret_here
```

### 3. Configure Strava API redirect URI

In your Strava API application settings (https://www.strava.com/settings/api):
- Set **Authorization Callback Domain** to: `localhost`

### 4. Run the app
```bash
npm start
```

Open http://localhost:3000 in your browser.

### 5. Connect Strava

Click "Connect with Strava" and authorize the app. You'll be redirected back with your last 6 weeks of run data displayed.

---

## What's next

Phase 2 will add:
- AI-generated 7-day training plan based on your data
- Weekly check-in questions (fatigue, terrain, availability)
- Garmin structured workout export (.FIT files)
