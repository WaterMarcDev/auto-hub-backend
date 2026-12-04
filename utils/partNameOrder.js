// Alphabetical order of part names: the order of the part codes
// (utils/partCode.js), the Parts list and the Master Parts list.
// A -> Z ignoring capitals, spaces and symbols ("fuelTank" = "Fuel Tank"),
// numbers in natural order ("Engine 2" before "Engine 10").
//
// Sorted in code, NOT with a MongoDB collation: Azure Cosmos DB / DocumentDB
// (used by Veridex DEV and production) rejects collation
// ("collation is not supported in the find command yet").
const NAME_ORDER_OPTIONS = Object.freeze({ sensitivity: "accent", numeric: true, ignorePunctuation: true });

// Compare two part names. 0 = the same name for sorting ("fuelTank" and
// "Fuel Tank"). A missing name sorts first.
const comparePartNames = (a, b) =>
  String(a ?? "").localeCompare(String(b ?? ""), "en", NAME_ORDER_OPTIONS);

// Compare two records by name, then by _id so equal names keep a fixed order
// (pages never repeat or skip a record).
const byNameThenId = (field = "name") => (a, b) =>
  comparePartNames(a?.[field], b?.[field]) || String(a?._id).localeCompare(String(b?._id));

module.exports = { comparePartNames, byNameThenId };
