const { runAllCollectors } = require('../collectors/runCollectors');
const { generateAllRankFiles } = require('../algorithms/overall_score');
const { syncArtificialAnalysis } = require('../../services/artificialAnalysisSync');
const { syncSubscriptionTiers } = require('../../services/subscriptionTierSync');
const { generateSampleReport } = require('../../services/sampleReportService');

/**
 * Complete Audex AI Benchmark Automation Pipeline
 */
async function runAudexPipeline() {
  console.log('====================================================');
  console.log('🚀 Starting Audex AI Aggregation Pipeline (Artificial Analysis & LiveBench AI)');
  console.log('====================================================');

  const startTime = Date.now();

  try {
    // Phase 1: Web Scrape Artificial Analysis & LiveBench AI Math Data
    console.log('\n--- Phase 1: Scraping Benchmark Data (Artificial Analysis & LiveBench AI) ---');
    const scrapedModels = await runAllCollectors();

    // Phase 2: Category Scoring & Rank File Generation (keep generated lists in memory for Phase 3)
    console.log('\n--- Phase 2: Generating 30 Category Rank Files ---');
    const generatedCategories = {};
    const totalRankFiles = await generateAllRankFiles(scrapedModels, scrapedModels?.livebenchModels, generatedCategories);

    // Phase 3: Synchronize raw_data.json & Local Database (skip duplicate tier sync since Phase 4 runs it)
    console.log('\n--- Phase 3: Generating raw_data.json & Local Database Sync ---');
    const syncedModels = await syncArtificialAnalysis(scrapedModels, {
      skipSubscriptionSync: true,
      preloadedCategories: generatedCategories
    });

    // Phase 4: Synchronize subscription_tiers.json & SaaS Plans
    console.log('\n--- Phase 4: Auto-syncing Subscription Tiers & SaaS Plans ---');
    await syncSubscriptionTiers(scrapedModels);

    // Phase 5: Synchronize and Auto-update Canonical Sample Audit Report (non-fatal if it fails)
    console.log('\n--- Phase 5: Auto-updating Daily Canonical Sample Report with Latest Models ---');
    let sampleReport = null;
    try {
      sampleReport = await generateSampleReport({ log: false });
    } catch (sampleErr) {
      console.warn('⚠️ Sample report auto-update warning (non-fatal):', sampleErr.message);
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    const fetchedAt = new Date().toISOString();
    const overallCount = Array.isArray(generatedCategories.overall) ? generatedCategories.overall.length : 0;
    const newestModels = scrapedModels
      .filter(m => m && (m.releaseDate || m.release_date))
      .sort((a, b) => new Date(b.releaseDate || b.release_date) - new Date(a.releaseDate || a.release_date))
      .slice(0, 5)
      .map(m => ({ name: m.name, release_date: m.releaseDate || m.release_date }));

    console.log('\n====================================================');
    console.log(`🎉 Audex AI Pipeline completed successfully in ${elapsed}s!`);
    console.log(`📊 Models Scraped & Processed: ${scrapedModels.length}`);
    console.log(`📐 LiveBench Math Models: ${(scrapedModels?.livebenchModels || []).length}`);
    console.log(`💾 Rank Files Updated in backend/data/rank/: ${totalRankFiles}`);
    console.log(`💳 Subscription Tiers Synchronized: Active`);
    if (sampleReport) {
      console.log(`📄 Daily Sample Report Updated: ${sampleReport.createdAt} ($${sampleReport.savings?.totalMonthly}/mo savings across ${sampleReport.savings?.recommendations?.length || 0} allocations)`);
    }
    console.log('====================================================\n');

    return {
      success: true,
      fetched_at: fetchedAt,
      modelsProcessed: Array.isArray(syncedModels) ? syncedModels.length : scrapedModels.length,
      overallCount,
      livebenchModelsProcessed: (scrapedModels?.livebenchModels || []).length,
      rankFilesUpdated: totalRankFiles,
      newestModels,
      sampleReportUpdated: !!sampleReport,
      sampleReportTimestamp: sampleReport?.createdAt || null,
      sampleReportSavings: sampleReport?.savings?.totalMonthly ?? null,
      elapsedSeconds: elapsed
    };
  } catch (error) {
    console.error('❌ Audex AI Pipeline Error:', error.message, error.stack);
    throw error;
  }
}

if (require.main === module) {
  runAudexPipeline()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = { runAudexPipeline };
