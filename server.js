require('dotenv').config();
const express = require('express');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static('public'));
app.use(express.json());

// ── Token management — auto-refresh when expired ───────────────────────────
let tokenData = {
  accessToken:  process.env.STRAVA_ACCESS_TOKEN,
  refreshToken: process.env.STRAVA_REFRESH_TOKEN,
  expiresAt:    parseInt(process.env.STRAVA_TOKEN_EXPIRES_AT || '0'),
};

async function getValidToken() {
  const now = Math.floor(Date.now() / 1000);
  // Refresh if expires within 5 minutes
  if (tokenData.expiresAt - now < 300) {
    console.log('Token expired or expiring soon — refreshing...');
    try {
      const res = await axios.post('https://www.strava.com/oauth/token', {
        client_id:     process.env.STRAVA_CLIENT_ID,
        client_secret: process.env.STRAVA_CLIENT_SECRET,
        refresh_token: tokenData.refreshToken,
        grant_type:    'refresh_token',
      });
      tokenData.accessToken  = res.data.access_token;
      tokenData.refreshToken = res.data.refresh_token;
      tokenData.expiresAt    = res.data.expires_at;

      // Persist new tokens back to .env so they survive server restarts
      const envPath = path.join(__dirname, '.env');
      let envContent = fs.readFileSync(envPath, 'utf8');
      envContent = envContent
        .replace(/STRAVA_ACCESS_TOKEN=.*/,  `STRAVA_ACCESS_TOKEN=${tokenData.accessToken}`)
        .replace(/STRAVA_REFRESH_TOKEN=.*/, `STRAVA_REFRESH_TOKEN=${tokenData.refreshToken}`)
        .replace(/STRAVA_TOKEN_EXPIRES_AT=.*/, `STRAVA_TOKEN_EXPIRES_AT=${tokenData.expiresAt}`);

      // Add STRAVA_TOKEN_EXPIRES_AT if not already present
      if (!envContent.includes('STRAVA_TOKEN_EXPIRES_AT')) {
        envContent += `\nSTRAVA_TOKEN_EXPIRES_AT=${tokenData.expiresAt}`;
      }
      fs.writeFileSync(envPath, envContent);
      console.log('Token refreshed and saved. Expires:', new Date(tokenData.expiresAt * 1000).toISOString());
    } catch (e) {
      console.error('Token refresh failed:', e.response?.data || e.message);
      throw new Error('Could not refresh Strava token. Check STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET, and STRAVA_REFRESH_TOKEN in .env');
    }
  }
  return tokenData.accessToken;
}

// ── Cache athlete-level data (zones + stats) — fetched once per server session
let athleteCache = null;

async function getAthleteData() {
  if (athleteCache) return athleteCache;
  try {
    const token = await getValidToken();
    // Fetch athlete profile and HR zones in parallel
    const [zonesRes, athleteRes] = await Promise.allSettled([
      axios.get('https://www.strava.com/api/v3/athlete/zones', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      axios.get('https://www.strava.com/api/v3/athlete', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ]);

    const hrZones = zonesRes.status === 'fulfilled' ? zonesRes.value.data?.heart_rate?.zones || null : null;
    const athlete = athleteRes.status === 'fulfilled' ? athleteRes.value.data : null;

    // Fetch stats dynamically using athlete ID — works for any Strava user
    let stats = null;
    if (athlete?.id) {
      const statsRes = await axios.get(`https://www.strava.com/api/v3/athletes/${athlete.id}/stats`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(e => { console.warn('Stats fetch failed:', e.message); return null; });
      stats = statsRes?.data || null;
    }

    athleteCache = { hrZones, stats, athlete };
    console.log('Athlete data cached:', {
      hrZones: hrZones ? `${hrZones.length} zones` : 'none',
      stats: stats ? 'loaded' : 'none',
      athlete: athlete ? athlete.firstname : 'none',
    });
    return athleteCache;
  } catch (e) {
    console.warn('Athlete data fetch failed:', e.message);
    return { hrZones: null, stats: null, athlete: null };
  }
}

// ── Activities endpoint ────────────────────────────────────────────────────
app.get('/api/activities', async (req, res) => {
  const sixWeeksAgo = Math.floor(Date.now() / 1000) - 6 * 7 * 24 * 60 * 60;
  try {
    const token = await getValidToken();
    const [listRes, athleteData] = await Promise.all([
      axios.get('https://www.strava.com/api/v3/athlete/activities', {
        headers: { Authorization: `Bearer ${token}` },
        params: { after: sixWeeksAgo, per_page: 100 },
      }),
      getAthleteData(),
    ]);
    const runs = listRes.data.filter(a => a.type === 'Run' || a.sport_type === 'Run');
    const enriched = await fetchAllRunDetails(runs, athleteData);
    const summary = buildSummary(enriched, athleteData);
    res.json({ runs: enriched, summary, athleteData });
  } catch (err) {
    console.error('Activities error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to fetch activities. Token may be expired.' });
  }
});

// ── Summary endpoint ───────────────────────────────────────────────────────
app.get('/api/summary', async (req, res) => {
  const sixWeeksAgo = Math.floor(Date.now() / 1000) - 6 * 7 * 24 * 60 * 60;
  try {
    const token = await getValidToken();
    const [listRes, athleteData] = await Promise.all([
      axios.get('https://www.strava.com/api/v3/athlete/activities', {
        headers: { Authorization: `Bearer ${token}` },
        params: { after: sixWeeksAgo, per_page: 100 },
      }),
      getAthleteData(),
    ]);
    const runs = listRes.data.filter(a => a.type === 'Run' || a.sport_type === 'Run');
    const enriched = await fetchAllRunDetails(runs, athleteData);
    const summary = buildSummary(enriched, athleteData);

    const payload = {
      generatedAt: new Date().toISOString().split('T')[0],

      // ── Athlete context ──────────────────────────────────────────────────
      athleteContext: {
        name: athleteData.athlete?.firstname || 'Yannick',
        weight: athleteData.athlete?.weight || null,
        // Actual Strava-configured HR zones
        configuredHRZones: athleteData.hrZones
          ? athleteData.hrZones.map((z, i) => ({
              zone: i + 1,
              min: z.min,
              max: z.max === -1 ? 'max' : z.max,
            }))
          : null,
        // All-time and recent stats
        allTimeStats: athleteData.stats ? {
          totalRunsAllTime: athleteData.stats.all_run_totals?.count,
          totalDistanceAllTimeKm: athleteData.stats.all_run_totals?.distance
            ? Math.round(athleteData.stats.all_run_totals.distance / 1000)
            : null,
          ytdRuns: athleteData.stats.ytd_run_totals?.count,
          ytdDistanceKm: athleteData.stats.ytd_run_totals?.distance
            ? Math.round(athleteData.stats.ytd_run_totals.distance / 1000)
            : null,
          recentRuns4wk: athleteData.stats.recent_run_totals?.count,
          recentDistance4wkKm: athleteData.stats.recent_run_totals?.distance
            ? Math.round(athleteData.stats.recent_run_totals.distance / 1000)
            : null,
          recentElevation4wkM: athleteData.stats.recent_run_totals?.elevation_gain
            ? Math.round(athleteData.stats.recent_run_totals.elevation_gain)
            : null,
        } : null,
      },

      // ── 6-week profile ───────────────────────────────────────────────────
      athleteProfile: {
        avgWeeklyKm: summary.trend.avgWeeklyKm,
        peakWeekKm: summary.trend.peakWeekKm,
        avgLongRunKm: summary.trend.avgLongRunKm,
        avgRunsPerWeek: summary.trend.avgRunsPerWeek,
        avgHR: summary.trend.avgHR,
        fitness_CTL: summary.trend.currentCTL,
        fatigue_ATL: summary.trend.currentATL,
        form_TSB: summary.trend.tsb,
      },

      // ── Weekly breakdown ─────────────────────────────────────────────────
      weeklyBreakdown: summary.weeks.map(w => ({
        weekStart: w.weekStart,
        runs: w.runCount,
        distanceKm: w.totalDistanceKm,
        avgPace: w.avgPace,
        avgHR: w.avgHR,
        longestRunKm: w.longestRunKm,
        elevationM: Math.round(w.totalElevationM),
        durationMin: Math.round(w.totalDurationMin),
        movingVsElapsedRatio: w.movingVsElapsedRatio,
        avgNormalizedPower: w.avgNormalizedPower,
        zoneDistribution: w.zoneDistribution,
      })),

      // ── Recent runs — full granularity ───────────────────────────────────
      recentRuns: enriched
        .sort((a, b) => new Date(b.date) - new Date(a.date))
        .slice(0, 10)
        .map(r => ({
          date: r.date,
          name: r.name,
          type: r.workoutLabel,
          distanceKm: r.distanceKm,
          movingTimeSec: r.movingTimeSec,
          elapsedTimeSec: r.elapsedTimeSec,
          stoppedTimeSec: r.stoppedTimeSec,
          avgPace: r.avgPace,
          avgHR: r.avgHR,
          maxHR: r.maxHR,
          cadenceSpm: r.avgCadenceSpm,
          elevationM: r.elevationGainM,
          durationMin: r.durationMin,
          calories: r.calories,
          weather: r.weather,
          // Power metrics
          power: r.powerStats || null,
          // HR analysis
          cardiacDrift: r.hrStream?.cardiacDrift || null,
          hrZones: r.hrStream?.zones || null,
          // Activity-level HR zones from Strava
          activityHRZones: r.activityHRZones || null,
          // Pace analysis
          paceConsistency: r.paceStats?.paceConsistency || null,
          // Pacing split analysis
          pacingAnalysis: analyzePacing(r.laps || [], r.avgPace),
          // Lap-by-lap breakdown
          laps: r.laps || [],
          // Strava km splits
          splitsMetric: r.splitsMetric || [],
          // Segment efforts (top 5 by effort)
          segmentEfforts: (r.segmentEfforts || []).slice(0, 5),
          // Best efforts
          bestEfforts: (r.bestEfforts || []).filter(e =>
            ['400m', '1/2 mile', '1k', '1 mile', '2 mile', '5k', '10k', 'Half-Marathon', 'Marathon'].includes(e.name)
          ),
        })),

      paceReference: derivePaceZones(enriched),
      powerReference: derivePowerZones(enriched),
    };

    res.json(payload);
  } catch (err) {
    console.error('Summary error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to generate summary' });
  }
});

// ── Fetch all run details (batched) ───────────────────────────────────────
async function fetchAllRunDetails(runs, athleteData) {
  const results = [];
  const BATCH = 4; // reduced to stay within rate limits with more calls per run
  for (let i = 0; i < runs.length; i += BATCH) {
    const batch = runs.slice(i, i + BATCH);
    const settled = await Promise.allSettled(batch.map(run => fetchRunDetail(run, athleteData)));
    settled.forEach((r, idx) => {
      if (r.status === 'fulfilled') results.push(r.value);
      else {
        console.warn(`Detail failed for ${batch[idx].id}:`, r.reason?.message);
        results.push(enrichRunFromList(batch[idx]));
      }
    });
    if (i + BATCH < runs.length) await sleep(400);
  }
  return results;
}

async function fetchRunDetail(run, athleteData) {
  const token = await getValidToken();
  // Fetch detail, streams, and activity HR zones in parallel
  const [detailRes, streamsRes, activityZonesRes] = await Promise.allSettled([
    axios.get(`https://www.strava.com/api/v3/activities/${run.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
    axios.get(`https://www.strava.com/api/v3/activities/${run.id}/streams`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { keys: 'heartrate,cadence,velocity_smooth,altitude,grade_smooth,watts,distance,time', key_by_type: true },
    }),
    axios.get(`https://www.strava.com/api/v3/activities/${run.id}/zones`, {
      headers: { Authorization: `Bearer ${token}` },
    }),
  ]);

  if (detailRes.status === 'rejected') throw new Error('Detail fetch failed');

  const d = detailRes.value.data;
  const s = streamsRes.status === 'fulfilled' ? streamsRes.value.data : {};
  const zones = activityZonesRes.status === 'fulfilled' ? activityZonesRes.value.data : null;

  // Stream analysis
  const hrStats      = analyzeHRStream(s.heartrate?.data || [], athleteData.hrZones);
  const cadenceStats = analyzeCadenceStream(s.cadence?.data || []);
  const gradeStats   = analyzeGradeStream(s.grade_smooth?.data || []);
  const paceStats    = analyzePaceStream(s.velocity_smooth?.data || []);
  const powerStats   = analyzePowerStream(s.watts?.data || []);

  // Activity HR zones from Strava
  const activityHRZones = zones
    ? (zones.find(z => z.type === 'heartrate')?.distribution_buckets || null)
    : null;

  // Laps with power
  const laps = (d.laps || []).map(lap => ({
    lapIndex: lap.lap_index,
    distanceKm: parseFloat((lap.distance / 1000).toFixed(2)),
    movingTimeSec: lap.moving_time,
    elapsedTimeSec: lap.elapsed_time,
    avgPace: lap.average_speed > 0 ? formatPace(1000 / lap.average_speed) : null,
    avgHR: lap.average_heartrate ? Math.round(lap.average_heartrate) : null,
    maxHR: lap.max_heartrate ? Math.round(lap.max_heartrate) : null,
    elevationGain: lap.total_elevation_gain || 0,
    avgCadenceSpm: lap.average_cadence ? Math.round(lap.average_cadence * 2) : null,
    avgWatts: lap.average_watts ? Math.round(lap.average_watts) : null,
  }));

  // Strava km splits
  const splitsMetric = (d.splits_metric || []).map(s => ({
    split: s.split,
    distanceM: Math.round(s.distance),
    movingTimeSec: s.moving_time,
    elapsedTimeSec: s.elapsed_time,
    avgPace: s.average_speed > 0 ? formatPace(1000 / s.average_speed) : null,
    avgHR: s.average_heartrate ? Math.round(s.average_heartrate) : null,
    elevationDiff: s.elevation_difference ? parseFloat(s.elevation_difference.toFixed(1)) : null,
    paceZone: s.pace_zone || null,
  }));

  // Segment efforts (top segments by PR rank or elapsed time)
  const segmentEfforts = (d.segment_efforts || [])
    .filter(e => e.segment)
    .map(e => ({
      name: e.segment.name,
      distanceM: Math.round(e.segment.distance),
      elapsedSec: e.elapsed_time,
      avgWatts: e.average_watts ? Math.round(e.average_watts) : null,
      avgHR: e.average_heartrate ? Math.round(e.average_heartrate) : null,
      prRank: e.pr_rank || null,
      komRank: e.kom_rank || null,
    }))
    .sort((a, b) => (a.prRank || 99) - (b.prRank || 99));

  const bestEfforts = (d.best_efforts || []).map(e => ({
    name: e.name,
    distanceM: e.distance,
    elapsedSec: e.elapsed_time,
    pace: e.elapsed_time > 0 && e.distance > 0 ? formatPace((e.elapsed_time / e.distance) * 1000) : null,
  }));

  // Weather
  const weather = d.weather_temperature != null ? {
    tempC: d.weather_temperature,
    humidity: d.weather_humidity || null,
    windSpeedMs: d.weather_windspeed || null,
    condition: d.weather_description || null,
  } : null;

  return {
    id: d.id,
    name: d.name,
    date: d.start_date_local.split('T')[0],
    startDateLocal: d.start_date_local,
    workoutType: d.workout_type || 0,
    workoutLabel: classifyWorkout(d.workout_type, d.distance / 1000),
    distanceKm: parseFloat((d.distance / 1000).toFixed(2)),
    movingTimeSec: d.moving_time,
    elapsedTimeSec: d.elapsed_time,
    stoppedTimeSec: Math.max(0, (d.elapsed_time || 0) - (d.moving_time || 0)),
    durationMin: Math.round(d.moving_time / 60),
    avgPace: d.average_speed > 0 ? formatPace(1000 / d.average_speed) : null,
    elevationGainM: d.total_elevation_gain,
    elevationPerKm: d.distance > 0 ? parseFloat((d.total_elevation_gain / (d.distance / 1000)).toFixed(1)) : 0,
    avgHR: d.average_heartrate ? Math.round(d.average_heartrate) : null,
    maxHR: d.max_heartrate ? Math.round(d.max_heartrate) : null,
    avgCadenceSpm: d.average_cadence ? Math.round(d.average_cadence * 2) : null,
    hrStream: hrStats,
    activityHRZones,
    cadenceStats,
    gradeStats,
    paceStats,
    powerStats,
    sufferScore: d.suffer_score || null,
    relativeEffort: d.relative_effort || d.suffer_score || null,
    calories: d.calories || null,
    weather,
    laps,
    splitsMetric,
    segmentEfforts,
    bestEfforts,
  };
}

function enrichRunFromList(run) {
  return {
    id: run.id, name: run.name,
    date: run.start_date_local.split('T')[0],
    startDateLocal: run.start_date_local,
    workoutType: run.workout_type || 0,
    workoutLabel: classifyWorkout(run.workout_type, run.distance / 1000),
    distanceKm: parseFloat((run.distance / 1000).toFixed(2)),
    movingTimeSec: run.moving_time,
    elapsedTimeSec: run.elapsed_time,
    stoppedTimeSec: Math.max(0, (run.elapsed_time || 0) - (run.moving_time || 0)),
    durationMin: Math.round(run.moving_time / 60),
    avgPace: run.average_speed > 0 ? formatPace(1000 / run.average_speed) : null,
    elevationGainM: run.total_elevation_gain,
    avgHR: run.average_heartrate ? Math.round(run.average_heartrate) : null,
    maxHR: run.max_heartrate ? Math.round(run.max_heartrate) : null,
    avgCadenceSpm: run.average_cadence ? Math.round(run.average_cadence * 2) : null,
    laps: [], splitsMetric: [], segmentEfforts: [], bestEfforts: [],
  };
}

// ── Stream analysis ────────────────────────────────────────────────────────
function analyzeHRStream(hrData, configuredZones) {
  if (!hrData.length) return null;
  const avg = Math.round(hrData.reduce((s, v) => s + v, 0) / hrData.length);
  const max = Math.max(...hrData);
  const min = Math.min(...hrData);

  // Use configured Strava zones if available, else estimate
  let zoneBounds;
  if (configuredZones && configuredZones.length >= 5) {
    zoneBounds = configuredZones.map(z => z.min);
    zoneBounds.push(999);
  } else {
    zoneBounds = [0, Math.round(max * 0.6), Math.round(max * 0.7), Math.round(max * 0.8), Math.round(max * 0.9), 999];
  }

  const zoneCounts = new Array(5).fill(0);
  hrData.forEach(hr => {
    for (let i = 4; i >= 0; i--) {
      if (hr >= zoneBounds[i]) { zoneCounts[i]++; break; }
    }
  });

  const total = hrData.length;
  const zones = zoneCounts.map((count, i) => ({
    zone: i + 1,
    seconds: count,
    pct: parseFloat(((count / total) * 100).toFixed(1)),
    range: configuredZones ? `${zoneBounds[i]}-${zoneBounds[i+1] === 999 ? 'max' : zoneBounds[i+1]}` : null,
  }));

  const third = Math.floor(hrData.length / 3);
  const firstAvg  = third > 0 ? Math.round(hrData.slice(0, third).reduce((s, v) => s + v, 0) / third) : avg;
  const lastAvg   = third > 0 ? Math.round(hrData.slice(-third).reduce((s, v) => s + v, 0) / third) : avg;

  return { avg, max, min, zones, cardiacDrift: lastAvg - firstAvg, usingConfiguredZones: !!configuredZones };
}

function analyzeCadenceStream(data) {
  if (!data.length) return null;
  const spm = data.map(v => v * 2);
  const avg = Math.round(spm.reduce((s, v) => s + v, 0) / spm.length);
  const variance = spm.reduce((s, v) => s + Math.pow(v - avg, 2), 0) / spm.length;
  return { avgSpm: avg, maxSpm: Math.max(...spm), minSpm: Math.min(...spm), stdDev: parseFloat(Math.sqrt(variance).toFixed(1)) };
}

function analyzeGradeStream(data) {
  if (!data.length) return null;
  const total = data.length;
  return {
    pctUphill:   parseFloat(((data.filter(g => g > 2).length  / total) * 100).toFixed(1)),
    pctDownhill: parseFloat(((data.filter(g => g < -2).length / total) * 100).toFixed(1)),
    pctFlat:     parseFloat(((data.filter(g => g >= -2 && g <= 2).length / total) * 100).toFixed(1)),
    avgGrade:    parseFloat((data.reduce((s, v) => s + v, 0) / total).toFixed(2)),
  };
}

function analyzePaceStream(data) {
  if (!data.length) return null;
  const paces = data.filter(v => v > 0).map(v => 1000 / v);
  if (!paces.length) return null;
  const avg = paces.reduce((s, v) => s + v, 0) / paces.length;
  const variance = paces.reduce((s, v) => s + Math.pow(v - avg, 2), 0) / paces.length;
  return {
    avgPace: formatPace(avg),
    paceConsistency: parseFloat((100 - Math.min((Math.sqrt(variance) / avg) * 100, 100)).toFixed(1)),
    stdDevSec: parseFloat(Math.sqrt(variance).toFixed(1)),
  };
}

function analyzePowerStream(data) {
  if (!data || !data.length) return null;
  const active = data.filter(v => v > 0);
  if (!active.length) return null;
  const avg = Math.round(active.reduce((s, v) => s + v, 0) / active.length);
  const max = Math.max(...active);
  // Normalized Power (NP) = 4th root of mean of 30s rolling average raised to 4th power
  const windowSize = 30;
  const rolling = [];
  for (let i = windowSize - 1; i < data.length; i++) {
    const window = data.slice(i - windowSize + 1, i + 1);
    rolling.push(window.reduce((s, v) => s + v, 0) / windowSize);
  }
  const np = rolling.length > 0
    ? Math.round(Math.pow(rolling.reduce((s, v) => s + Math.pow(v, 4), 0) / rolling.length, 0.25))
    : avg;
  // Variability Index
  const vi = avg > 0 ? parseFloat((np / avg).toFixed(2)) : null;
  return { avgWatts: avg, maxWatts: max, normalizedPower: np, variabilityIndex: vi };
}

// ── Pacing analysis ────────────────────────────────────────────────────────
function analyzePacing(laps, avgPace) {
  if (!laps || laps.length < 3) return null;
  const paces = laps.map(l => paceToSeconds(l.avgPace)).filter(p => p > 0);
  const hrs   = laps.map(l => l.avgHR).filter(h => h);
  if (!paces.length) return null;
  const half = Math.floor(paces.length / 2);
  const firstHalfAvg  = paces.slice(0, half).reduce((a, b) => a + b, 0) / half;
  const secondHalfAvg = paces.slice(half).reduce((a, b) => a + b, 0) / (paces.length - half);
  const delta = Math.round(secondHalfAvg - firstHalfAvg);
  const firstHR  = hrs.slice(0, Math.floor(hrs.length / 2));
  const secondHR = hrs.slice(Math.floor(hrs.length / 2));
  const hrDelta  = firstHR.length && secondHR.length
    ? Math.round(secondHR.reduce((a,b)=>a+b,0)/secondHR.length - firstHR.reduce((a,b)=>a+b,0)/firstHR.length)
    : null;
  let style;
  if (delta < -10) style = 'negative_split';
  else if (delta > 20) style = 'positive_split';
  else style = 'even_split';
  return {
    style,
    firstHalfAvgPace:  formatPace(firstHalfAvg),
    secondHalfAvgPace: formatPace(secondHalfAvg),
    paceDeltaSec: delta,
    hrDelta,
    paceRangeSec: Math.round(Math.max(...paces) - Math.min(...paces)),
  };
}

// ── Summary builder ────────────────────────────────────────────────────────
function buildSummary(runs, athleteData) {
  const weeklyData = {};
  runs.forEach(run => {
    const date = new Date(run.startDateLocal || run.date);
    const day = date.getDay();
    const monday = new Date(date);
    monday.setDate(date.getDate() - ((day + 6) % 7));
    const weekKey = monday.toISOString().split('T')[0];
    if (!weeklyData[weekKey]) {
      weeklyData[weekKey] = {
        weekStart: weekKey, totalDistanceKm: 0, totalDurationMin: 0,
        totalElevationM: 0, totalLoad: 0, runCount: 0,
        hrValues: [], zoneSeconds: [0,0,0,0,0],
        movingTimeSec: 0, elapsedTimeSec: 0, npValues: [], runs: [],
      };
    }
    const w = weeklyData[weekKey];
    w.totalDistanceKm  += run.distanceKm;
    w.totalDurationMin += run.durationMin;
    w.totalElevationM  += run.elevationGainM;
    w.totalLoad        += run.relativeEffort || 0;
    w.runCount++;
    w.movingTimeSec  += run.movingTimeSec || 0;
    w.elapsedTimeSec += run.elapsedTimeSec || 0;
    if (run.avgHR) w.hrValues.push(run.avgHR);
    if (run.hrStream?.zones) run.hrStream.zones.forEach((z, i) => { w.zoneSeconds[i] += z.seconds; });
    if (run.powerStats?.normalizedPower) w.npValues.push(run.powerStats.normalizedPower);
    w.runs.push(run);
  });

  const weeks = Object.values(weeklyData).sort((a, b) => a.weekStart.localeCompare(b.weekStart));
  weeks.forEach(w => {
    w.totalDistanceKm = parseFloat(w.totalDistanceKm.toFixed(2));
    w.avgPace = w.totalDurationMin > 0 && w.totalDistanceKm > 0
      ? formatPace((w.totalDurationMin * 60) / (w.totalDistanceKm * 1000) * 1000) : null;
    w.avgHR = w.hrValues.length ? Math.round(w.hrValues.reduce((a,b)=>a+b,0) / w.hrValues.length) : null;
    w.longestRunKm = Math.max(...w.runs.map(r => r.distanceKm));
    w.movingVsElapsedRatio = w.elapsedTimeSec > 0
      ? parseFloat((w.movingTimeSec / w.elapsedTimeSec).toFixed(2)) : null;
    w.avgNormalizedPower = w.npValues.length
      ? Math.round(w.npValues.reduce((a,b)=>a+b,0) / w.npValues.length) : null;
    const totalZoneSec = w.zoneSeconds.reduce((a,b)=>a+b,0);
    w.zoneDistribution = totalZoneSec > 0
      ? w.zoneSeconds.map((s, i) => ({ zone: i+1, seconds: s, pct: parseFloat(((s/totalZoneSec)*100).toFixed(1)) }))
      : null;
    delete w.hrValues; delete w.zoneSeconds; delete w.npValues;
  });

  const loadCurve = computeLoadCurve(runs);
  const trend = {
    avgWeeklyKm:    parseFloat((weeks.reduce((s,w)=>s+w.totalDistanceKm,0) / (weeks.length||1)).toFixed(1)),
    peakWeekKm:     Math.max(...weeks.map(w=>w.totalDistanceKm)),
    avgLongRunKm:   parseFloat((weeks.reduce((s,w)=>s+w.longestRunKm,0) / (weeks.length||1)).toFixed(1)),
    totalRuns:      weeks.reduce((s,w)=>s+w.runCount,0),
    avgRunsPerWeek: parseFloat((weeks.reduce((s,w)=>s+w.runCount,0) / (weeks.length||1)).toFixed(1)),
    avgHR: (() => { const hrs = weeks.filter(w=>w.avgHR).map(w=>w.avgHR); return hrs.length ? Math.round(hrs.reduce((a,b)=>a+b,0)/hrs.length) : null; })(),
    currentATL: loadCurve.atl, currentCTL: loadCurve.ctl, tsb: loadCurve.tsb,
  };
  return { weeks, trend, loadCurve };
}

function computeLoadCurve(runs) {
  const sorted = [...runs].sort((a,b) => new Date(a.date)-new Date(b.date));
  if (!sorted.length) return { atl: 0, ctl: 0, tsb: 0 };
  const loadByDay = {};
  sorted.forEach(run => {
    const load = run.relativeEffort || run.sufferScore
      || Math.round((run.durationMin/60)*50*(run.avgHR ? run.avgHR/140 : 1));
    loadByDay[run.date] = (loadByDay[run.date] || 0) + load;
  });
  const today = new Date();
  const dailyLoads = [];
  for (let i = 41; i >= 0; i--) {
    const d = new Date(today); d.setDate(today.getDate() - i);
    dailyLoads.push(loadByDay[d.toISOString().split('T')[0]] || 0);
  }
  let ctl = 0, atl = 0;
  const ctlK = 2/(42+1), atlK = 2/(7+1);
  dailyLoads.forEach(load => { ctl = load*ctlK + ctl*(1-ctlK); atl = load*atlK + atl*(1-atlK); });
  return { atl: Math.round(atl), ctl: Math.round(ctl), tsb: Math.round(ctl-atl) };
}

function derivePaceZones(runs) {
  const recent = runs.filter(r => r.avgPace && r.avgHR).sort((a,b)=>new Date(b.date)-new Date(a.date)).slice(0,15);
  if (!recent.length) return null;
  const easy  = recent.filter(r => r.avgHR < 140);
  const tempo = recent.filter(r => r.avgHR > 150 && r.distanceKm < 15);
  const avgEasy  = easy.length  ? easy.reduce((s,r)=>s+paceToSeconds(r.avgPace),0)/easy.length   : null;
  const avgTempo = tempo.length ? tempo.reduce((s,r)=>s+paceToSeconds(r.avgPace),0)/tempo.length  : null;
  const best5k  = runs.flatMap(r=>r.bestEfforts||[]).find(e=>e.name==='5k');
  const best10k = runs.flatMap(r=>r.bestEfforts||[]).find(e=>e.name==='10k');
  return {
    easyPace:   avgEasy  ? formatPace(avgEasy)+' /km'  : null,
    tempoPace:  avgTempo ? formatPace(avgTempo)+' /km' : null,
    best5kPace:  best5k?.pace  ? best5k.pace+' /km'  : null,
    best10kPace: best10k?.pace ? best10k.pace+' /km' : null,
  };
}

function derivePowerZones(runs) {
  const withPower = runs.filter(r => r.powerStats?.normalizedPower);
  if (!withPower.length) return null;
  const nps = withPower.map(r => r.powerStats.normalizedPower);
  const avgNP = Math.round(nps.reduce((a,b)=>a+b,0)/nps.length);
  const maxNP = Math.max(...nps);
  // Estimate FTP at ~95% of best 20-min effort NP (rough proxy without a proper FTP test)
  const estimatedFTP = Math.round(maxNP * 0.92);
  return {
    avgNormalizedPower: avgNP,
    maxNormalizedPower: maxNP,
    estimatedFTP: estimatedFTP,
    powerZones: {
      z1_recovery:  `< ${Math.round(estimatedFTP * 0.55)}w`,
      z2_aerobic:   `${Math.round(estimatedFTP * 0.55)}-${Math.round(estimatedFTP * 0.75)}w`,
      z3_tempo:     `${Math.round(estimatedFTP * 0.75)}-${Math.round(estimatedFTP * 0.90)}w`,
      z4_threshold: `${Math.round(estimatedFTP * 0.90)}-${Math.round(estimatedFTP * 1.05)}w`,
      z5_vo2max:    `> ${Math.round(estimatedFTP * 1.05)}w`,
    },
  };
}

function paceToSeconds(p) { if (!p) return 0; const [m,s]=p.split(':').map(Number); return m*60+(s||0); }
function formatPace(s) { const m=Math.floor(s/60),sec=Math.round(s%60); return `${m}:${sec.toString().padStart(2,'0')}`; }
function classifyWorkout(t,km) { if(t===1)return'race';if(t===2)return'long_run';if(t===3)return'workout';if(km>=16)return'long_run';if(km<=6)return'easy';return'moderate'; }
function sleep(ms) { return new Promise(r=>setTimeout(r,ms)); }

app.listen(PORT, () => console.log(`\nStrava Coach running at http://localhost:${PORT}\n`));
