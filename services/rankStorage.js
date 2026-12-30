const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const RankData = require('../models/RankData');
const cache = require('./cacheService');

const RANK_DIR = path.join(__dirname, '../data/rank');
const RAW_DATA_PATH = path.join(__dirname, '../data/raw_data.json');
const SUBSCRIPTION_TIERS_PATH = path.join(__dirname, '../data/subscription_tiers.json');

const CACHE_TTL_SECONDS = 30 * 60; // 30 minutes TTL in L1 Memory / L2 Redis
const RAW_DATA_STALE_CHECK_MS = 60 * 1000; // Re-check MongoDB updated_at at most once per minute

// Tracks last known MongoDB RankData(key:'raw_data').updated_at for cross-instance freshness
const rawDataCacheState = {
  updatedAtMs: 0,
  checkedAtMs: 0
};

function stripNullFields(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && v !== undefined && !(typeof v === 'number' && isNaN(v))) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function invalidateRawDataCache() {
  rawDataCacheState.updatedAtMs = 0;
  rawDataCacheState.checkedAtMs = 0;
}

/**
 * Save rank category data to Cache, MongoDB Atlas and ephemeral disk cache.
 */
async function saveRankCategory(categoryKey, data) {
  // Update multi-tier cache
  await cache.set(`audex:rank:${categoryKey}`, data, CACHE_TTL_SECONDS);

  // 1. Save to MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      await RankData.findOneAndUpdate(
        { key: categoryKey },
        { data, updated_at: new Date() },
        { upsert: true, new: true }
      );
    } catch (err) {
      console.warn(`⚠️ MongoDB RankData save warning for [${categoryKey}]:`, err.message);
    }
  }

  // 2. Save to local data/rank if writable, otherwise fallback to /tmp/rank
  try {
    await fs.promises.mkdir(RANK_DIR, { recursive: true }).catch(() => {});
    await fs.promises.writeFile(path.join(RANK_DIR, `${categoryKey}.json`), JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {
    try {
      const tmpDir = path.join('/tmp', 'rank');
      await fs.promises.mkdir(tmpDir, { recursive: true }).catch(() => {});
      await fs.promises.writeFile(path.join(tmpDir, `${categoryKey}.json`), JSON.stringify(data, null, 2), 'utf8').catch(() => {});
    } catch (_) {}
  }
}

/**
 * Get rank category data: Multi-tier Cache -> MongoDB Atlas -> local data/rank -> /tmp.
 */
async function getRankCategory(categoryKey) {
  // Check multi-tier cache (L1 Memory -> L2 Redis)
  const cached = await cache.get(`audex:rank:${categoryKey}`);
  if (cached) {
    return cached;
  }

  // 1. Check MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      const doc = await RankData.findOne({ key: categoryKey }).lean();
      if (doc && doc.data) {
        await cache.set(`audex:rank:${categoryKey}`, doc.data, CACHE_TTL_SECONDS);
        return doc.data;
      }
    } catch (err) {
      console.warn(`⚠️ MongoDB RankData read warning for [${categoryKey}]:`, err.message);
    }
  }

  // 2. Check local data/rank directory
  const localRankPath = path.join(RANK_DIR, `${categoryKey}.json`);
  try {
    const content = await fs.promises.readFile(localRankPath, 'utf8');
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed) && parsed.length > 0) {
      await cache.set(`audex:rank:${categoryKey}`, parsed, CACHE_TTL_SECONDS);
      return parsed;
    }
  } catch (_) {}

  // 3. Fallback to /tmp asynchronously
  const tmpPath = path.join('/tmp/rank', `${categoryKey}.json`);
  try {
    const content = await fs.promises.readFile(tmpPath, 'utf8');
    const parsed = JSON.parse(content);
    await cache.set(`audex:rank:${categoryKey}`, parsed, CACHE_TTL_SECONDS);
    return parsed;
  } catch (_) {}

  return null;
}

/**
 * Prunes null/unused fields from rawData payload so it fits comfortably
 * inside MongoDB's 16MB BSON limit while preserving all Market Intel & audit fields.
 */
function pruneRawDataForDb(rawData) {
  if (!rawData) return null;

  const prunedCategories = {};
  if (rawData.categories) {
    for (const [catKey, catList] of Object.entries(rawData.categories)) {
      if (Array.isArray(catList)) {
        prunedCategories[catKey] = catList.map(m => {
          const entry = {
            rank: m.rank,
            slug: m.slug,
            name: m.name,
            organization: m.organization || m.model_creator?.name || 'Unknown'
          };
          if (m.modelId) entry.modelId = m.modelId;
          if (m.rating !== null && m.rating !== undefined) entry.rating = m.rating;
          if (m.pricing) {
            const p = stripNullFields({
              price_1m_input_tokens: m.pricing.price_1m_input_tokens,
              price_1m_output_tokens: m.pricing.price_1m_output_tokens
            });
            if (p) entry.pricing = p;
          }
          const evals = stripNullFields(m.evaluations);
          if (evals) entry.evaluations = evals;
          const catScores = stripNullFields(m.category_scores);
          if (catScores) entry.category_scores = catScores;
          if (m.median_output_tokens_per_second) entry.median_output_tokens_per_second = m.median_output_tokens_per_second;
          if (m.median_time_to_first_token_seconds) entry.median_time_to_first_token_seconds = m.median_time_to_first_token_seconds;
          if (m.context_length) entry.context_length = m.context_length;
          return entry;
        });
      }
    }
  }

  const pruned = {
    fetched_at_utc: rawData.fetched_at_utc || new Date().toISOString(),
    categories: prunedCategories,
    sources: {
      llms: {
        status: rawData.sources?.llms?.status || 200,
        data: (rawData.sources?.llms?.data || []).map(m => {
          const item = {
            slug: m.slug,
            name: m.name,
            organization: m.organization || m.model_creator?.name || m.creator || 'Unknown',
            model_creator: m.model_creator || { name: m.organization || m.creator || 'Unknown' }
          };
          if (m.modelId) item.modelId = m.modelId;
          if (m.release_date) item.release_date = m.release_date;
          if (m.rating !== null && m.rating !== undefined) item.rating = m.rating;
          if (m.rank !== null && m.rank !== undefined) item.rank = m.rank;
          const pricing = stripNullFields(m.pricing);
          if (pricing) item.pricing = pricing;
          const evals = stripNullFields(m.evaluations);
          if (evals) item.evaluations = evals;
          const tps = m.median_output_tokens_per_second ?? m.throughput;
          const ttft = m.median_time_to_first_token_seconds ?? m.ttft;
          if (tps !== null && tps !== undefined) item.median_output_tokens_per_second = tps;
          if (ttft !== null && ttft !== undefined) item.median_time_to_first_token_seconds = ttft;
          if (m.context_length !== null && m.context_length !== undefined) item.context_length = m.context_length;
          return item;
        })
      },
      text_to_image: rawData.sources?.text_to_image || [],
      image_editing: rawData.sources?.image_editing || [],
      text_to_speech: rawData.sources?.text_to_speech || [],
      text_to_video: rawData.sources?.text_to_video || [],
      image_to_video: rawData.sources?.image_to_video || []
    }
  };
  return pruned;
}

/**
 * Save raw_data JSON payload to Cache, MongoDB Atlas and local disk asynchronously.
 */
async function saveRawData(rawData) {
  const nowDate = new Date();
  // Update multi-tier cache and invalidate derived caches
  await cache.set('audex:raw_data', rawData, CACHE_TTL_SECONDS);
  await cache.del('audex:analysis:raw_data');
  await cache.del('audex:models:all_docs');
  await cache.del('audex:models:list');
  rawDataCacheState.updatedAtMs = nowDate.getTime();
  rawDataCacheState.checkedAtMs = nowDate.getTime();

  // 1. Save to MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      const payloadToSave = pruneRawDataForDb(rawData);
      const saved = await RankData.findOneAndUpdate(
        { key: 'raw_data' },
        { data: payloadToSave, updated_at: nowDate },
        { upsert: true, new: true }
      );
      if (saved?.updated_at) {
        rawDataCacheState.updatedAtMs = new Date(saved.updated_at).getTime();
      }
      const approxBytes = Buffer.byteLength(JSON.stringify(payloadToSave));
      console.log(`💾 Saved raw_data to MongoDB Atlas (${(approxBytes / 1024 / 1024).toFixed(2)} MB)`);
    } catch (err) {
      console.warn('⚠️ MongoDB RawData save warning:', err.message);
    }
  }

  // 2. Attempt asynchronous local file system write
  try {
    const outputDir = path.join(__dirname, '../data');
    await fs.promises.mkdir(outputDir, { recursive: true }).catch(() => {});
    await fs.promises.writeFile(RAW_DATA_PATH, JSON.stringify(rawData, null, 2), 'utf8');
    console.log(`💾 Saved raw_data.json to local disk (async): ${RAW_DATA_PATH}`);
  } catch (fsErr) {
    // Read-only filesystem on Vercel fallback
    try {
      await fs.promises.writeFile('/tmp/raw_data.json', JSON.stringify(rawData, null, 2), 'utf8');
      console.log('💾 Saved raw_data.json to /tmp/raw_data.json (async)');
    } catch (_) {}
  }
}

/**
 * Get raw_data JSON payload: Multi-tier Cache (validated against MongoDB updated_at) -> MongoDB Atlas -> local disk -> /tmp.
 */
async function getRawData() {
  const now = Date.now();
  const cached = await cache.get('audex:raw_data');

  // If MongoDB is connected and we have a cached copy, verify updated_at at most once per minute
  // so updates written by backup cron jobs or other serverless instances propagate automatically.
  if (cached && mongoose.connection.readyState === 1 && (now - rawDataCacheState.checkedAtMs >= RAW_DATA_STALE_CHECK_MS)) {
    rawDataCacheState.checkedAtMs = now;
    try {
      const meta = await RankData.findOne({ key: 'raw_data' }).select('updated_at').lean();
      if (meta?.updated_at) {
        const dbUpdatedMs = new Date(meta.updated_at).getTime();
        if (dbUpdatedMs <= rawDataCacheState.updatedAtMs) {
          return cached;
        }
        // Newer version exists in MongoDB — fall through to reload it
      } else {
        return cached;
      }
    } catch (_) {
      return cached;
    }
  } else if (cached) {
    return cached;
  }

  // 1. Check MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      const doc = await RankData.findOne({ key: 'raw_data' }).lean();
      if (doc && doc.data) {
        rawDataCacheState.updatedAtMs = doc.updated_at ? new Date(doc.updated_at).getTime() : now;
        rawDataCacheState.checkedAtMs = now;
        await cache.set('audex:raw_data', doc.data, CACHE_TTL_SECONDS);
        return doc.data;
      }
    } catch (err) {
      console.warn('⚠️ MongoDB RawData read warning:', err.message);
    }
  }

  // 2. Fallback to /tmp if newer than local bundled file (e.g., synced on Vercel when MongoDB read fails)
  let tmpParsed = null;
  let tmpMtime = 0;
  try {
    const stat = await fs.promises.stat('/tmp/raw_data.json');
    const content = await fs.promises.readFile('/tmp/raw_data.json', 'utf8');
    tmpParsed = JSON.parse(content);
    tmpMtime = stat.mtimeMs;
  } catch (_) {}

  // 3. Fallback to local file system asynchronously
  let localParsed = null;
  let localMtime = 0;
  try {
    const stat = await fs.promises.stat(RAW_DATA_PATH);
    const content = await fs.promises.readFile(RAW_DATA_PATH, 'utf8');
    localParsed = JSON.parse(content);
    localMtime = stat.mtimeMs;
  } catch (_) {}

  const chosen = (tmpParsed && (!localParsed || tmpMtime >= localMtime)) ? tmpParsed : localParsed;
  if (chosen) {
    rawDataCacheState.checkedAtMs = now;
    await cache.set('audex:raw_data', chosen, CACHE_TTL_SECONDS);
    return chosen;
  }

  return null;
}

/**
 * Save subscription_tiers JSON payload to Cache, MongoDB Atlas and local disk asynchronously.
 */
async function saveSubscriptionTiers(tiersData) {
  await cache.set('audex:tiers:raw', tiersData, CACHE_TTL_SECONDS);
  await cache.del('audex:tiers:list'); // Invalidate grouped tiers cache

  // 1. Save to MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      await RankData.findOneAndUpdate(
        { key: 'subscription_tiers' },
        { data: tiersData, updated_at: new Date() },
        { upsert: true, new: true }
      );
    } catch (err) {
      console.warn('⚠️ MongoDB SubscriptionTiers save warning:', err.message);
    }
  }

  // 2. Attempt local file system write asynchronously
  try {
    const outputDir = path.join(__dirname, '../data');
    await fs.promises.mkdir(outputDir, { recursive: true }).catch(() => {});
    await fs.promises.writeFile(SUBSCRIPTION_TIERS_PATH, JSON.stringify(tiersData, null, 2), 'utf8');
    console.log(`💾 Saved subscription_tiers.json to local disk (async): ${SUBSCRIPTION_TIERS_PATH}`);
  } catch (fsErr) {
    // Read-only filesystem on Vercel fallback
    try {
      await fs.promises.writeFile('/tmp/subscription_tiers.json', JSON.stringify(tiersData, null, 2), 'utf8');
      console.log('💾 Saved subscription_tiers.json to /tmp/subscription_tiers.json (async)');
    } catch (_) {}
  }
}

/**
 * Get subscription_tiers JSON payload: Multi-tier Cache -> MongoDB Atlas -> local disk -> /tmp.
 */
async function getSubscriptionTiers() {
  const cached = await cache.get('audex:tiers:raw');
  if (cached && Array.isArray(cached) && cached.length > 0) {
    return cached;
  }

  // 1. Check MongoDB Atlas if connected
  if (mongoose.connection.readyState === 1) {
    try {
      const doc = await RankData.findOne({ key: 'subscription_tiers' }).lean();
      if (doc && doc.data && Array.isArray(doc.data) && doc.data.length > 0) {
        await cache.set('audex:tiers:raw', doc.data, CACHE_TTL_SECONDS);
        return doc.data;
      }
    } catch (err) {
      console.warn('⚠️ MongoDB SubscriptionTiers read warning:', err.message);
    }
  }

  // 2. Fallback to local file system asynchronously
  try {
    const content = await fs.promises.readFile(SUBSCRIPTION_TIERS_PATH, 'utf8');
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed) && parsed.length > 0) {
      await cache.set('audex:tiers:raw', parsed, CACHE_TTL_SECONDS);
      return parsed;
    }
  } catch (_) {}

  // 3. Fallback to /tmp asynchronously
  try {
    const content = await fs.promises.readFile('/tmp/subscription_tiers.json', 'utf8');
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed) && parsed.length > 0) {
      await cache.set('audex:tiers:raw', parsed, CACHE_TTL_SECONDS);
      return parsed;
    }
  } catch (_) {}

  return [];
}

module.exports = {
  saveRankCategory,
  getRankCategory,
  saveRawData,
  getRawData,
  invalidateRawDataCache,
  saveSubscriptionTiers,
  getSubscriptionTiers
};
