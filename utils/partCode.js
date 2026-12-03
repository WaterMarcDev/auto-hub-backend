const Part = require("../models/Part.model");

// Master Part codes: 001, 002, 003 ... always in ALPHABETICAL order of the
// part names (001 = first name A -> Z). Codes are assigned automatically and
// the whole list is re-arranged whenever a part is added, renamed or deleted,
// so a new part takes its alphabetical place and the parts after it move up
// by one. Searching a code (e.g. "001", or just "1") finds that part and every
// inventory item of it, for any make / model / year.
//
// Numbered: the parts offered in Car Intake Step 3 (not deleted, not removed
// from the CRM, see utils/removedParts.js). Deleted / removed parts have no
// code.
const PART_CODE_DIGITS = 3; // 001 ... 999, then 1000, 1001 ...

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const formatPartCode = (n) => String(n).padStart(PART_CODE_DIGITS, "0");

// Search text -> the code it means: digits only, padded ("1" -> "001",
// " 001 " -> "001"); null when the text is not a code.
const toPartCode = (value) => {
  const text = String(value ?? "").trim();
  if (!/^\d{1,9}$/.test(text)) return null;
  return formatPartCode(Number(text));
};

// A -> Z ignoring capitals; numbers in names in natural order ("Engine 2"
// before "Engine 10"). Two parts with the same name keep a fixed order.
const alphabetical = (a, b) =>
  // Same rule as the lists' database sort (utils/partNameOrder.js): capitals,
  // spaces and symbols ignored, numbers in natural order.
  String(a.name || "").localeCompare(String(b.name || ""), "en", {
    sensitivity: "accent",
    numeric: true,
    ignorePunctuation: true,
  }) ||
  String(a._id).localeCompare(String(b._id));

// Give every part its alphabetical code. Only parts whose code is wrong are
// written: first their old code is cleared, then the new one is set (codes
// are unique, so two parts can't swap codes in one step). Returns how many
// codes changed.
const renumberOnce = async () => {
  const { isRemovedPart } = require("./removedParts"); // here, never in a load cycle
  const all = await Part.find({}).select("_id name code deleted").lean();
  const numbered = all.filter((p) => !p.deleted && !isRemovedPart(p.name)).sort(alphabetical);

  const target = new Map(numbered.map((p, i) => [String(p._id), formatPartCode(i + 1)]));
  const changes = all.filter((p) => (target.get(String(p._id)) || null) !== (p.code || null));
  if (!changes.length) return 0;

  const clears = changes
    .filter((p) => p.code)
    .map((p) => ({ updateOne: { filter: { _id: p._id }, update: { $unset: { code: "" } } } }));
  if (clears.length) await Part.bulkWrite(clears, { ordered: false });
  const sets = changes
    .filter((p) => target.has(String(p._id)))
    .map((p) => ({ updateOne: { filter: { _id: p._id }, update: { $set: { code: target.get(String(p._id)) } } } }));
  if (sets.length) await Part.bulkWrite(sets, { ordered: false });
  return changes.length;
};

// Re-arrange all codes A -> Z. Called after a part is added, renamed or
// deleted, when the server starts, and when the part list loads. One run at
// a time per server; a call made during a run waits for one more run, so the
// latest change is always included. A clash with another server doing the
// same at that moment is retried.
let running = null;
let again = false;
const renumberPartCodes = () => {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    let changed = 0;
    do {
      again = false;
      for (let attempt = 1; ; attempt += 1) {
        try {
          changed += await renumberOnce();
          break;
        } catch (err) {
          const duplicate = err?.code === 11000 || /E11000/.test(err?.message || "");
          if (!duplicate || attempt >= 3) throw err;
        }
      }
    } while (again);
    if (changed) console.log(`Part codes: ${changed} code(s) re-arranged in alphabetical order`);
    return changed;
  })().finally(() => {
    running = null;
  });
  return running;
};

// Names of the (not deleted) master parts with this code.
const partNamesForCode = async (search) => {
  const code = toPartCode(search);
  if (!code) return [];
  const parts = await Part.find({ code, deleted: { $ne: true } }).select("name").lean();
  return parts.map((p) => p.name).filter(Boolean);
};

// Inventory items store the part under its Car Intake key ("Wiring Harness"
// is saved as "wiringHarness": letters and digits only, camelCase), so names
// are compared on their letters and digits only, ignoring case, spaces and
// symbols: "Wiring Harness" = "wiringHarness" = "wiring_harness".
const nameKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Regex matching every stored form of a part name: its letter / digit
// groups in order, with any (or no) spaces or symbols between them.
const anyFormNameRegex = (name) => {
  const groups = String(name || "").split(/[^A-Za-z0-9]+/).filter(Boolean).map(escapeRegex);
  return new RegExp(`^[^A-Za-z0-9]*${groups.join("[^A-Za-z0-9]*")}[^A-Za-z0-9]*$`, "i");
};

// Inventory search on part name: the name contains the search text, OR the
// search is a part code and the item is that part (in any stored form).
// Returns a condition to add to the query.
const inventoryPartSearchCondition = async (search) => {
  const text = String(search ?? "").trim();
  // Name: the words in order, with any (or no) spaces / symbols between them,
  // so "Fuel Tank", "fuel  tank" and "fueltank" all find "fuelTank".
  const groups = text.split(/[^A-Za-z0-9]+/).filter(Boolean).map(escapeRegex);
  const namePattern = groups.length ? groups.join("[^A-Za-z0-9]*") : escapeRegex(text);
  const conditions = [{ partName: { $regex: namePattern, $options: "i" } }];
  const names = (await partNamesForCode(text)).filter((n) => nameKey(n));
  if (names.length) conditions.push({ partName: { $in: names.map(anyFormNameRegex) } });
  return { $or: conditions };
};

// Inventory items of the part(s) with exactly this code (the Code dropdown on
// Master Parts). A code no part has matches nothing.
const inventoryPartCodeCondition = async (codeText) => {
  const names = (await partNamesForCode(codeText)).filter((n) => nameKey(n));
  if (!names.length) return { _id: { $in: [] } };
  return { partName: { $in: names.map(anyFormNameRegex) } };
};

// Part name key -> code, for showing the code next to inventory items (which
// store the part name, not a link to the master part). The catalog is small,
// so every coded part is loaded and matched by name key.
const partCodeMapForNames = async (names) => {
  if (!names.some(Boolean)) return new Map();
  const parts = await Part.find({ deleted: { $ne: true }, code: { $exists: true, $nin: [null, ""] } })
    .select("name code")
    .lean();
  // Two master parts with the same name (e.g. an older duplicate
  // "Transmission"): the item shows the lower code, every time.
  const map = new Map();
  for (const p of [...parts].sort((a, b) => String(a.code).localeCompare(String(b.code), "en", { numeric: true }))) {
    if (!map.has(nameKey(p.name))) map.set(nameKey(p.name), p.code);
  }
  return map;
};
const codeForName = (map, name) => map.get(nameKey(name)) || null;

module.exports = {
  renumberPartCodes,
  PART_CODE_DIGITS,
  formatPartCode,
  toPartCode,
  partNamesForCode,
  inventoryPartSearchCondition,
  inventoryPartCodeCondition,
  partCodeMapForNames,
  codeForName,
};
