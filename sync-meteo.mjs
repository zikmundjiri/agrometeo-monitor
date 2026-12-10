import fs from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const WU_API_KEY = process.env.WU_API_KEY;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

const MAX_GAP_MS = 10 * 60 * 1000;      // Max povolená mezera mezi měřeními (10 min)
const MAX_START_LAG_MS = 15 * 60 * 1000; // Max zpoždění prvního záznamu po půlnoci
const MAX_STALE_MS = 20 * 60 * 1000;     // Max stáří posledního měření vůči aktuálnímu běhu

const delay = ms => new Promise(res => setTimeout(res, ms));

function median(values) {
  const nums = values
    .filter(v => typeof v === "number" && !Number.isNaN(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}

function maxVal(values) {
  const nums = values.filter(v => typeof v === "number" && !Number.isNaN(v));
  if (nums.length === 0) return null;
  return Math.max(...nums);
}

function getPragueParts(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Prague",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false
  }).formatToParts(dateObj);

  const get = t => parts.find(p => p.type === t)?.value;
  const yyyy = get("year");
  const mm = get("month");
  const dd = get("day");
  const hh = Number(get("hour"));

  return {
    yyyy,
    mm,
    dd,
    hh,
    ymdCompact: `${yyyy}${mm}${dd}`,
    ymdDash: `${yyyy}-${mm}-${dd}`,
    hourPrefix: `${yyyy}-${mm}-${dd}T${String(hh).padStart(2, "0")}`
  };
}

function getYesterdayDash(dateObj = new Date()) {
  const yDate = new Date(dateObj.getTime() - 24 * 60 * 60 * 1000);
  return getPragueParts(yDate).ymdDash;
}

function getPragueMidnightUtcMs(ymdDash) {
  const guessUtc = Date.parse(`${ymdDash}T00:00:00Z`);
  for (let offsetHours = -2; offsetHours <= 2; offsetHours++) {
    const candidate = guessUtc - offsetHours * 3600 * 1000;
    const fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Europe/Prague",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    }).format(new Date(candidate));
    if (fmt === `${ymdDash} 00:00:00`) {
      return candidate;
    }
  }
  return guessUtc - 3600 * 1000;
}

function parseValidObservations(obsList, minTs) {
  return obsList
    .map(o => ({
      ts: new Date(o.obsTimeUtc).getTime(),
      temp: o.metric?.tempAvg ?? o.metric?.temp,
      precip: o.metric?.precipTotal ?? 0
    }))
    .filter(
      p =>
        !Number.isNaN(p.ts) &&
        p.ts >= minTs &&
        typeof p.temp === "number" &&
        p.temp > -50 &&
        p.temp < 60
    )
    .sort((a, b) => a.ts - b.ts);
}

function evaluateIncremental(obsList, { midnightMs, nowMs, lastStoredTs, lastStoredPrecip }) {
  const isFirstRunToday = !lastStoredTs;
  const filterSince = isFirstRunToday ? midnightMs : lastStoredTs + 1;
  const points = parseValidObservations(obsList, filterSince);

  if (isFirstRunToday) {
    if (points.length === 0) {
      return { valid: false, reason: "no_data_since_midnight", newPoints: [] };
    }
    if (points[0].ts - midnightMs > MAX_START_LAG_MS) {
      return { valid: false, reason: "late_start_after_midnight", newPoints: [] };
    }
    for (let i = 1; i < points.length; i++) {
      if (points[i].ts - points[i - 1].ts > MAX_GAP_MS) {
        return { valid: false, reason: "gap_over_10_min", newPoints: [] };
      }
    }
  } else {
    if (points.length === 0) {
      if (nowMs - lastStoredTs > MAX_STALE_MS) {
        return { valid: false, reason: "stale_since_last_run", newPoints: [] };
      }
      const last = { ts: lastStoredTs, precip: lastStoredPrecip ?? 0 };
      return {
        valid: true,
        reason: null,
        newPoints: [],
        currentTemp: null,
        precipToday: last.precip
      };
    }

    if (points[0].ts - lastStoredTs > MAX_GAP_MS) {
      return { valid: false, reason: "gap_after_last_stored", newPoints: [] };
    }
    for (let i = 1; i < points.length; i++) {
      if (points[i].ts - points[i - 1].ts > MAX_GAP_MS) {
        return { valid: false, reason: "gap_over_10_min", newPoints: [] };
      }
    }
  }

  const latestPt = points[points.length - 1];
  if (nowMs - latestPt.ts > MAX_STALE_MS) {
    return { valid: false, reason: "stale_last_reading", newPoints: [] };
  }

  return {
    valid: true,
    reason: null,
    newPoints: points,
    currentTemp: latestPt.temp,
    precipToday: typeof latestPt.precip === "number" && latestPt.precip >= 0 ? latestPt.precip : 0
  };
}

async function fetchStationRawDay(stationId, ymdCompact) {
  const url = `https://api.weather.com/v2/pws/history/all?stationId=${stationId}&format=json&units=m&numericPrecision=decimal&date=${ymdCompact}&apiKey=${WU_API_KEY}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data.observations) ? data.observations : [];
}

async function fetchOpenMeteoFallback(lat, lon, ymdDash, hourPrefix) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&start_date=${ymdDash}&end_date=${ymdDash}` +
    `&hourly=temperature_2m,precipitation&timezone=Europe%2FPrague`;

  const res = await fetch(url);
  if (!res.ok) return { currentTemp: null, precipToday: null };

  const data = await res.json();
  const times = data.hourly?.time ?? [];
  const temps = data.hourly?.temperature_2m ?? [];
  const precips = data.hourly?.precipitation ?? [];

  let currentTemp = null;
  let precipSumToday = 0;
  let hasPrecip = false;

  for (let i = 0; i < times.length; i++) {
    const tStr = String(times[i]);
    if (!tStr.startsWith(ymdDash)) continue;

    if (typeof precips[i] === "number" && !Number.isNaN(precips[i])) {
      precipSumToday += precips[i];
      hasPrecip = true;
    }
    if (tStr.startsWith(hourPrefix) && typeof temps[i] === "number") {
      currentTemp = temps[i];
    }
  }

  if (currentTemp === null) {
    for (let i = temps.length - 1; i >= 0; i--) {
      if (String(times[i]).startsWith(ymdDash) && typeof temps[i] === "number") {
        currentTemp = temps[i];
        break;
      }
    }
  }

  return {
    currentTemp,
    precipToday: hasPrecip ? precipSumToday : null
  };
}

async function cleanupOldData(now) {
  const twoDaysAgoIso = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const cutoffDate = getPragueParts(new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)).ymdDash;

  await supabase.from("station_readings_15m").delete().lt("measured_at", twoDaysAgoIso);
  await supabase.from("station_day_status").delete().lt("local_date", cutoffDate);
}

export async function runCycle() {
  const rawConfig = await fs.readFile(new URL("./villages.config.json", import.meta.url), "utf8");
  const villages = JSON.parse(rawConfig);

  const now = new Date();
  const nowMs = now.getTime();
  const p = getPragueParts(now);
  const yesterdayDash = getYesterdayDash(now);
  const midnightMs = getPragueMidnightUtcMs(p.ymdDash);

  if (p.hh === 0) {
    await cleanupOldData(now);
  }

  for (const village of villages) {
    const { data: existingStatuses } = await supabase
      .from("station_day_status")
      .select("station_id, is_valid_today, last_precip_mm")
      .eq("village_name", village.name)
      .eq("local_date", p.ymdDash);

    const statusMap = new Map((existingStatuses ?? []).map(r => [r.station_id, r]));
    const activeStations = [];

    for (const stationId of village.stations) {
      const dayStat = statusMap.get(stationId);
      if (dayStat && dayStat.is_valid_today === false) {
        continue;
      }

      const { data: lastStoredRows } = await supabase
        .from("station_readings_15m")
        .select("measured_at, temp_c, precip_today_mm")
        .eq("village_name", village.name)
        .eq("station_id", stationId)
        .eq("local_date", p.ymdDash)
        .order("measured_at", { ascending: false })
        .limit(1);

      const lastRow = lastStoredRows?.[0] ?? null;
      const lastStoredTs = lastRow ? new Date(lastRow.measured_at).getTime() : null;
      const lastStoredPrecip = lastRow?.precip_today_mm ?? dayStat?.last_precip_mm ?? 0;

      try {
        const obsList = await fetchStationRawDay(stationId, p.ymdCompact);
        await delay(400);

        const result = evaluateIncremental(obsList, {
          midnightMs,
          nowMs,
          lastStoredTs,
          lastStoredPrecip
        });

        if (result.valid) {
          const tempForActive = result.currentTemp ?? lastRow?.temp_c ?? null;
          if (tempForActive !== null) {
            activeStations.push({
              stationId,
              currentTemp: Number(tempForActive),
              precipToday: Number(result.precipToday)
            });
          }

          if (result.newPoints.length > 0) {
            const rowsToInsert = result.newPoints.map(pt => ({
              village_name: village.name,
              station_id: stationId,
              measured_at: new Date(pt.ts).toISOString(),
              local_date: p.ymdDash,
              temp_c: Number(pt.temp.toFixed(2)),
              precip_today_mm: Number((pt.precip >= 0 ? pt.precip : 0).toFixed(2))
            }));

            await supabase
              .from("station_readings_15m")
              .upsert(rowsToInsert, { onConflict: "village_name,station_id,measured_at" });
          }

          await supabase.from("station_day_status").upsert(
            {
              village_name: village.name,
              station_id: stationId,
              local_date: p.ymdDash,
              is_valid_today: true,
              invalid_reason: null,
              last_precip_mm: Number(result.precipToday.toFixed(2)),
              updated_at: now.toISOString()
            },
            { onConflict: "village_name,station_id,local_date" }
          );
        } else {
          await supabase.from("station_day_status").upsert(
            {
              village_name: village.name,
              station_id: stationId,
              local_date: p.ymdDash,
              is_valid_today: false,
              invalid_reason: result.reason,
              last_precip_mm: null,
              updated_at: now.toISOString()
            },
            { onConflict: "village_name,station_id,local_date" }
          );
        }
      } catch (err) {
        console.warn(`Chyba stanice ${stationId} (${village.name}):`, err.message);
      }
    }

    const stationCount = activeStations.length;
    let currentTemp = null;
    let precipToday = null;

    if (stationCount > 0) {
      currentTemp = median(activeStations.map(s => s.currentTemp));
      precipToday = maxVal(activeStations.map(s => s.precipToday));
    } else {
      const fallback = await fetchOpenMeteoFallback(village.lat, village.lon, p.ymdDash, p.hourPrefix);
      currentTemp = fallback.currentTemp;
      precipToday = fallback.precipToday;
    }

    const { data: yesterdayValidRows } = await supabase
      .from("station_day_status")
      .select("last_precip_mm")
      .eq("village_name", village.name)
      .eq("local_date", yesterdayDash)
      .eq("is_valid_today", true);

    const yesterdayPrecips = (yesterdayValidRows ?? [])
      .map(r => r.last_precip_mm)
      .filter(v => typeof v === "number" && !Number.isNaN(v));

    const precipYesterday = yesterdayPrecips.length > 0 ? maxVal(yesterdayPrecips) : null;

    await supabase.from("village_weather_status").upsert(
      {
        village_id: village.id,
        village_name: village.name,
        station_count: stationCount,
        current_temp_c: currentTemp !== null ? Number(currentTemp.toFixed(2)) : null,
        precip_today_mm: precipToday !== null ? Number(precipToday.toFixed(2)) : null,
        precip_yesterday_mm: precipYesterday !== null ? Number(Number(precipYesterday).toFixed(2)) : null,
        updated_at: now.toISOString()
      },
      { onConflict: "village_name" }
    );
  }
}

runCycle();
