// Alphabetical order of part names (Master Parts list), the same order as the
// part codes (utils/partCode.js): A -> Z ignoring capitals, spaces and
// symbols ("fuelTank" = "Fuel Tank"), numbers in natural order ("Engine 2"
// before "Engine 10").
//
// Used by the query AND by the matching index on Inventory.partName
// (models/Inventory.model.js): MongoDB only uses an index for a sort when the
// collation is exactly the same, so both must come from here.
const PART_NAME_COLLATION = Object.freeze({
  locale: "en",
  strength: 2, // ignore capitals
  numericOrdering: true, // 2 before 10
  alternate: "shifted", // ignore spaces and symbols
});

module.exports = { PART_NAME_COLLATION };
