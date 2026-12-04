// Record counts for the Dashboard / Analytics cards ("Active Business
// Records"): Check-Ins, Customers, Signed Waivers, Inventory Parts, ...
//
// The quick estimate (estimatedDocumentCount, read from collection metadata)
// can fail or come back as 0 on some hosted MongoDB-compatible databases
// (e.g. Azure Cosmos DB). Before, any failure was hidden and the card simply
// showed 0. Now:
//   - a failed estimate is logged and the exact count is used instead;
//   - an estimate of 0 is checked with the exact count (cheap when the
//     collection really is empty), so a wrong 0 is never shown;
//   - only if the exact count fails too is 0 shown, and that is logged.
const LOG_PREFIX = "[RECORD COUNTS]";

const countRecords = async (Model, label = Model?.modelName || "records") => {
  if (!Model) return 0;
  try {
    const estimate = await Model.estimatedDocumentCount();
    if (estimate > 0) return estimate;
  } catch (err) {
    console.warn(`${LOG_PREFIX} ${label}: quick estimate failed (${err.message}); using exact count`);
  }
  try {
    return await Model.countDocuments({});
  } catch (err) {
    console.error(`${LOG_PREFIX} ${label}: count failed, showing 0:`, err.message);
    return 0;
  }
};

module.exports = { countRecords };
