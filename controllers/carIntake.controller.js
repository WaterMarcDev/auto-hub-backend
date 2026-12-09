const CarIntake = require("../models/CarIntake.model");
const Seller = require("../models/Seller.model");
const Customer = require("../models/Customer.model");
const { containsRegex, personSearchClauses, normalizeSearch, escapeRegex } = require("../utils/searchRegex");
const Transaction = require("../models/Transaction.model");
const xlsx = require("xlsx");
const fs = require("fs");
const path = require("path");
const EntryFee = require("../models/EntryFee.model");
const { applyIntakePartExclusions } = require("../utils/intakePartExclusions");
const { assertVehicleWeight, weightDecimalsError, weightLimitError } = require("../utils/vehicleWeight");
const {
  parseWeight,
  isBlank,
  TEXT_LIMITS: INVENTORY_TEXT_LIMITS,
} = require("../utils/inventoryFieldRules");

// Car dimensions (inches): optional, blank → not set, otherwise a number ≥ 0.
const DIMENSION_FIELDS = ["height", "width", "length"];
// Height / Width / Length (optional, inches): a number from 0 to
// MAX_DIMENSION_IN with at most 2 decimal places. Checked up front (an error
// thrown from toDimension inside the update loop would be a 500).
const MAX_DIMENSION_IN = 1000;
const carDimensionsError = (data) => {
  if (!data) return null;
  for (const [field, label] of [["height", "Height"], ["width", "Width"], ["length", "Length"]]) {
    const v = data[field];
    if (v === undefined || v === null || v === "") continue;
    const text = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : null;
    if (text === null || !/^\d+(\.\d+)?$/.test(text)) return `${label} must be a number of 0 or more`;
    const n = Number(text);
    if (n > MAX_DIMENSION_IN) return `${label} can be at most ${MAX_DIMENSION_IN.toLocaleString("en-US")} in`;
    if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return `${label} can have at most 2 decimal places`;
  }
  return null;
};
const toDimension = (v) => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error("Height, Width and Length must be positive numbers.");
  return n;
};
// Car Details text fields: trimmed, max length, and (for the required ones)
// never blank. Keep in sync with CAR_TEXT_LIMITS in the frontend
// (src/components/CarIntake/intakeConstants.js).
const CAR_TEXT_LIMITS = {
  make: 50,
  model: 50,
  trim: 50,
  color: 30,
  bodyClass: 100,
  chassisNo: 50,
  engine: 30,
  engineVariant: 100,
  scrapYardName: 100,
  scrapYardLocation: 100,
  fuelType: 50,
};
const CAR_TEXT_LABELS = {
  make: "Make",
  model: "Model",
  trim: "Trim",
  color: "Color",
  bodyClass: "Body Class",
  chassisNo: "Chassis No.",
  engine: "Engine Size",
  engineVariant: "Engine Variant",
  scrapYardName: "Where",
  scrapYardLocation: "Location",
  fuelType: "Fuel Type",
};
// Required in both the normal and the manual-VIN flow.
const CAR_TEXT_REQUIRED = ["make", "model", "trim", "color", "bodyClass", "fuelType"];
// Free-text descriptions on every step (same limit as the frontend's
// MAX_DESCRIPTION_LENGTH in src/utils/descriptionLimit.js).
const MAX_DESCRIPTION_LENGTH = 500;
const DESCRIPTION_FIELDS = [
  "description",
  "imageDescription",
  "partsDescription",
  "priceDescription",
  "kycDescription",
  "paymentDescription",
];

// Trims the Car Details text fields present in `data` (in place) and returns
// an error message for a blank required field or a too-long value, else null.
// Fields that are not in the request are left alone.
const normalizeCarText = (data) => {
  if (!data || typeof data !== "object") return null;
  for (const [field, max] of Object.entries(CAR_TEXT_LIMITS)) {
    if (data[field] === undefined || data[field] === null) continue;
    if (typeof data[field] !== "string" && typeof data[field] !== "number") {
      return `${CAR_TEXT_LABELS[field]} must be text`;
    }
    const raw = String(data[field]);
    const value = raw.trim();
    // Text of only spaces is never accepted (empty is allowed for the
    // optional fields).
    if (!value && raw.length > 0) {
      return `${CAR_TEXT_LABELS[field]} cannot be only spaces`;
    }
    if (!value && CAR_TEXT_REQUIRED.includes(field)) {
      return `${CAR_TEXT_LABELS[field]} is required`;
    }
    if (value.length > max) {
      return `${CAR_TEXT_LABELS[field]} must be at most ${max} characters`;
    }
    data[field] = value;
  }
  const descriptions = [
    ...DESCRIPTION_FIELDS.map((f) => [f, data[f]]),
    ["imageDescription", data.carImages?.imageDescription],
    ["partsDescription", data.partDetails?.partsDescription],
  ];
  for (const [field, value] of descriptions) {
    if (typeof value === "string" && value.length > 0 && !value.trim()) {
      return `Description (${field}) cannot be only spaces`;
    }
    if (typeof value === "string" && value.trim().length > MAX_DESCRIPTION_LENGTH) {
      return `Description (${field}) must be at most ${MAX_DESCRIPTION_LENGTH} characters`;
    }
  }
  return null;
};

// Payment amount (paidAmount) and method: when sent they must be a number
// greater than 0 and a non-blank method. Returns an error message or null.
// Payment step: the amount paid is the Final Price agreed in the Car Price
// step and cannot differ from it. Returns an error message, or null when
// they match or either one is not known yet.
const paidAmountMismatchError = (paidRaw, finalRaw) => {
  const paid = toFiniteAmount(paidRaw);
  const final = toFiniteAmount(finalRaw);
  if (paid === undefined || final === undefined || final <= 0) return null;
  if (Math.abs(paid - final) < 0.005) return null;
  return `The amount paid must be the Final Price from the Car Price step ($${final.toFixed(2)}). To change it, go back to the Car Price step.`;
};

const validatePaymentInput = (data) => {
  if (!data) return null;
  const paid = data.paidAmount;
  if (paid !== undefined) {
    const n = typeof paid === "string" ? Number(paid.trim() || NaN) : Number(paid);
    if (paid === null || typeof paid === "boolean" || !Number.isFinite(n) || n <= 0) {
      return "Final Price (paid amount) must be a number greater than 0";
    }
  }
  if (data.paymentMethod !== undefined && !String(data.paymentMethod ?? "").trim()) {
    return "Payment Method is required";
  }
  return null;
};

// Car Price weight and Final Price, when sent: a number, never negative,
// never text or only spaces. 0 stays allowed because the final submit sends
// 0 for a value that was never entered (the screens require > 0 themselves).
// Car Price step: Our Price and Customer Price are numbers from 0 to
// MAX_CAR_PRICE with at most 2 decimal places (same as the form).
const MAX_CAR_PRICE = 999999.99;
const carPriceError = (value, label) => {
  if (value === undefined || value === null || value === "") return null;
  const text = typeof value === "string" ? value.trim() : value;
  const n = typeof text === "string" ? Number(text) : text;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
    return `${label} must be a number of 0 or more`;
  }
  if (n > MAX_CAR_PRICE) {
    return `${label} can be at most $${MAX_CAR_PRICE.toLocaleString("en-US")}`;
  }
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    return `${label} can have at most 2 decimal places`;
  }
  return null;
};

const validatePriceNumbers = (data) => {
  if (!data) return null;
  const quoteError =
    carPriceError(data.ourPrice, "Our Price") ||
    carPriceError(data.customerPrice, "Customer Price") ||
    carPriceError(data.price?.ourPrice, "Our Price") ||
    carPriceError(data.price?.customerPrice, "Customer Price");
  if (quoteError) return quoteError;
  for (const [field, label] of [["actualWeight", "Weight"], ["finalPrice", "Final Price"]]) {
    const v = data[field];
    if (v === undefined || v === null) continue;
    const text = typeof v === "string" ? v.trim() : v;
    const n = typeof text === "string" ? (text === "" ? NaN : Number(text)) : Number(text);
    if (typeof v === "boolean" || typeof v === "object" || !Number.isFinite(n) || n < 0) {
      return `${label} must be a number of 0 or more`;
    }
  }
  return null;
};

// Step 3 (Car Diagnosis) part Weight / Dimensions. These parts later go to
// inventory (Add To Inventory -> bulkCreateInventory), so a selected part may
// only hold values the inventory accepts (utils/inventoryFieldRules.js):
//  - weight: blank, or a number 0 - 15,000 with up to 2 decimals (parseWeight);
//  - dimensions: blank, or text of at most 100 characters (the inventory
//    limit) in which every number has at most 5 digits, one decimal point and
//    2 decimals ("12.345", "1.2.3" and "1..2" are rejected).
// Valid values are stored trimmed; weight as a plain number string ("12.50" ->
// "12.5"). Parts that are not selected are left as they are (they never go
// to inventory and their boxes are disabled in the UI).
// Keep in sync with partDimensionsError / findDiagnosisPartError in the
// frontend (src/components/CarIntake/intakeConstants.js).
const MAX_PART_DIMENSIONS_LENGTH = INVENTORY_TEXT_LIMITS.dimensions;
const DIMENSION_NUMBER = /^(\d{1,5}(\.\d{0,2})?|\.\d{0,2})$/;
const partLabel = (key) =>
  String(key)
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (c) => c.toUpperCase());

const partDimensionsError = (value, label) => {
  if (typeof value !== "string" && typeof value !== "number") {
    return `${label} dimensions must be text`;
  }
  const text = String(value).trim().replace(/\s+/g, " ");
  if (text.length > MAX_PART_DIMENSIONS_LENGTH) {
    return `${label} dimensions must be at most ${MAX_PART_DIMENSIONS_LENGTH} characters`;
  }
  const numbers = text.split(/[^\d.]+/).filter(Boolean);
  if (numbers.some((n) => !DIMENSION_NUMBER.test(n))) {
    return `${label} dimensions: each number can have only one decimal point and up to 2 decimals (e.g. 24 x 12.5 x 6 in)`;
  }
  return null;
};

// Checks (and normalises in place) one parts object. Returns an error
// message for the first bad selected part, else null.
const MIN_PART_UNIT = 1;
const MAX_PART_UNIT = 10;
const validateIntakeParts = (parts) => {
  if (!parts || typeof parts !== "object" || Array.isArray(parts)) return null;
  for (const [key, part] of Object.entries(parts)) {
    if (!part || typeof part !== "object" || part.selected !== true) continue;
    const label = partLabel(key);
    // Unit of a selected part: a whole number from 1 to 10 (Car Diagnostic).
    if (part.unit !== undefined && part.unit !== null && part.unit !== "") {
      const unitText = String(part.unit).trim();
      const unit = Number(unitText);
      if (!/^\d+$/.test(unitText) || unit < MIN_PART_UNIT || unit > MAX_PART_UNIT) {
        return `${label} unit must be a whole number from ${MIN_PART_UNIT} to ${MAX_PART_UNIT}`;
      }
      part.unit = unit;
    }
    if (part.weight !== undefined && part.weight !== null) {
      if (isBlank(part.weight)) {
        part.weight = "";
      } else {
        const r = parseWeight(part.weight, `${label} weight`);
        if (r.error) return r.error;
        part.weight = String(r.value);
      }
    }
    if (part.dimensions !== undefined && part.dimensions !== null) {
      if (isBlank(part.dimensions)) {
        part.dimensions = "";
      } else {
        const err = partDimensionsError(part.dimensions, label);
        if (err) return err;
        part.dimensions = String(part.dimensions).trim().replace(/\s+/g, " ");
      }
    }
  }
  return null;
};

// Every parts object a create / update request can carry.
const validateRequestParts = (data) => {
  if (!data || typeof data !== "object") return null;
  for (const parts of [data.parts, data.partDetails?.parts, data.diagnosis]) {
    const err = validateIntakeParts(parts);
    if (err) return err;
  }
  return null;
};

// Step 5 Date of Selling: today or earlier. "Today" is the date in New
// Jersey (the yard's time zone), because the frontend sends the date picked
// on the yard's computers as "YYYY-MM-DD". Blank is left to the existing
// rules. Returns an error message or null.
const SELLING_DATE_TIME_ZONE = "America/New_York";
const dateInZone = (date) => {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: SELLING_DATE_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch (e) {
    return date.toISOString().slice(0, 10);
  }
};
const validateSellingDate = (value) => {
  if (value === undefined || value === null || value === "") return null;
  let day;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    day = value.trim();
    if (Number.isNaN(new Date(`${day}T00:00:00Z`).getTime())) {
      return "Date of Selling is not a valid date";
    }
  } else {
    const d = new Date(value);
    const badType =
      typeof value === "boolean" || (typeof value === "object" && !(value instanceof Date));
    if (badType || Number.isNaN(d.getTime())) {
      return "Date of Selling is not a valid date";
    }
    day = dateInZone(d);
  }
  if (day > dateInZone(new Date())) {
    return "Date of Selling cannot be a future date";
  }
  return null;
};

const carScrap = require("../services/carScrap.service");
const { UPLOAD_DIR } = require("../config/uploads");
const {
  syncPaidAmounts,
  applyPaidAmountsToDocs,
  toFiniteAmount,
} = require("../services/paidAmountSync.service");

// Statuses owned by the scrap workflow endpoints — never set via PATCH /:id/status.
const SCRAP_FLOW_STATUSES = ["ready-to-scrap", "elements-scraped", "scraped"];

// Helper to normalize image values: accept string or object, return string (prefer url then filename)
const normalizeImageValue = (val) => {
  if (!val && val !== 0) return undefined;
  if (typeof val === "string") return val;
  if (typeof val === "object") {
    if (val.url) return val.url;
    if (val.filename) return val.filename;
    if (val.name) return val.name;
    try {
      return JSON.stringify(val);
    } catch (e) {
      return undefined;
    }
  }
  return String(val);
};

// Helper to detect payment presence (treat 0 and '0' as valid paid amounts)
const hasPaymentIn = (data) => {
  if (!data) return false;
  const pa = data.payment && data.payment.paidAmount;
  const topPa = data.paidAmount;
  const val = pa !== undefined ? pa : topPa;
  const hasPaid =
    val !== undefined &&
    val !== null &&
    val !== "" &&
    !Number.isNaN(Number(val));

  const pm = data.payment && data.payment.paymentMethod;
  const topPm = data.paymentMethod;
  const method = pm !== undefined ? pm : topPm;
  const hasMethod =
    method !== undefined && method !== null && String(method).trim() !== "";

  return hasPaid || hasMethod;
};

// Strict parser for the optional Towing Fee.
// Returns undefined ONLY for intentionally omitted input; throws on invalid supplied input.
const MAX_TOWING_FEE = 1000;
const parseOptionalTowingFee = (value) => {
  // Only intentionally empty/missing input may resolve to undefined.
  if (value === undefined || value === null) return undefined;
  const type = typeof value;
  if (type === "string") {
    if (value.trim() === "") return undefined;
  } else if (type !== "number") {
    // Reject booleans, arrays, objects, functions, symbols, etc. instead of
    // letting Number() coerce them (e.g. [] -> 0, true -> 1).
    throw new Error("Towing fee must be a valid number");
  }
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error("Towing fee must be a valid number");
  if (n < 0) throw new Error("Towing fee cannot be negative");
  // At most $1,000 with at most 2 decimal places (same as the form).
  if (n > MAX_TOWING_FEE) {
    throw new Error(`Towing fee can be at most $${MAX_TOWING_FEE.toLocaleString("en-US")}`);
  }
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw new Error("Towing fee can have at most 2 decimal places");
  }
  return Math.round((n + Number.EPSILON) * 100) / 100;
};
// Error message for a bad towing fee, or null (used before anything is
// created, so a bad value is a clear 400 instead of "creation failed").
const towingFeeError = (value) => {
  try {
    parseOptionalTowingFee(value);
    return null;
  } catch (e) {
    return e.message;
  }
};

// Non-throwing reader for render/snapshot paths. Reads already-validated stored
// data defensively and never coerces raw user input.
const readTowingFee = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0
    ? Math.round((n + Number.EPSILON) * 100) / 100
    : 0;
};

// Determine status based on which step data is present
const computeStatusFrom = (data) => {
  // prefer explicit status if provided and valid
  try {
    const enumValues = CarIntake.schema.path("status").enumValues || [];
    if (data && data.status && enumValues.includes(data.status))
      return data.status;
  } catch (e) {
    // ignore and compute
  }

  const has = (obj) => obj && Object.keys(obj).length > 0;

  // Payment done (highest priority)
  if (hasPaymentIn(data)) return "payment-done";

  // KYC provided
  if (data && data.kyc && data.kyc.seller) return "kyc-uploaded";

  // Price provided
  if (
    data &&
    data.price &&
    (data.price.finalPrice || data.price.ourPrice || data.price.actualPrice)
  )
    return "price-uploaded";

  // Parts/diagnosis provided
  if (data && data.parts) {
    const p = data.parts;
    const partKeys = Object.keys(p || {}).filter(
      (k) => k !== "partsUploadedBy" && k !== "partsDescription"
    );
    for (const k of partKeys) {
      const v = p[k];
      if (
        v &&
        (v.selected === true || (v.unit && v.unit > 0) || typeof v === "string")
      )
        return "parts-uploaded";
    }
  }

  // Images provided
  if (data && data.imagesStep) {
    const imgs = data.imagesStep;
    const imgKeys = [
      "image1",
      "image2",
      "image3",
      "image4",
      "image5",
      "image6",
      "image7",
      "image8",
      "engineImage",
      "bootImage",
      "belowVehicleImage",
      "fullVehicleImage",
    ];
    for (const k of imgKeys) if (imgs[k]) return "images-uploaded";
  }

  // Car details provided
  if (data && data.carDetails) {
    const cd = data.carDetails;
    if (cd.make || cd.model || cd.year) return "details-uploaded";
  }

  // VIN fetched
  if (data && data.vin) return "vin-fetched";

  return "intake";
};

// @desc    Create new car intake (with seller and transaction)
// @route   POST /api/car-intake
// @access  Private
const createCarIntake = async (req, res) => {
  try {
    console.log("Received car intake data:", req.body);

    const formData = req.body;

    // Trim Car Details text; blank required / too-long values are rejected.
    // Also: part weight / dimensions inventory can accept, and no future
    // Date of Selling.
    const inputError =
      normalizeCarText(formData) ||
      weightDecimalsError(formData.weight, "Weight") ||
      weightDecimalsError(formData.actualWeight, "Weight") ||
      weightLimitError(formData.weight, "Weight") ||
      weightLimitError(formData.actualWeight, "Weight") ||
      carDimensionsError(formData) ||
      validatePriceNumbers(formData) ||
      validatePaymentInput(formData) ||
      paidAmountMismatchError(formData.paidAmount, formData.finalPrice) ||
      towingFeeError(formData.towingFee) ||
      validateRequestParts(formData) ||
      validateSellingDate(formData.sellingDate);
    if (inputError) {
      return res.status(400).json({ success: false, error: inputError });
    }

    // added by shiva
    formData.vin = String(formData.vin || "").trim().toUpperCase();

    // auto detect manual VIN
    formData.manualVinMode =
      formData.manualVinMode === true ||
      formData.manualVinMode === "true" ||
      formData.vin.length < 17;

    // safe defaults
    formData.year = formData.year ? Number(formData.year) : undefined;

    formData.make = formData.make?.toString().trim() || undefined;
    formData.model = formData.model?.toString().trim() || undefined;
    formData.trim = formData.trim?.toString().trim() || undefined;
    formData.color = formData.color?.toString().trim() || undefined;
    formData.bodyClass = formData.bodyClass?.toString().trim() || undefined;
    formData.fuelType = formData.fuelType?.toString().trim() || undefined;

    // normalize drive
    const allowedDrive = ["2WD", "4WD", "AWD", "FWD"];
    if (!allowedDrive.includes(formData.drive)) {
      formData.drive = "FWD";
    }

    // normalize transmission
    const allowedTransmission = ["Automatic", "Manual"];
    if (!allowedTransmission.includes(formData.transmission)) {
      formData.transmission = "Automatic";
    }
    // end here

    // Seller is now ObjectId from Customer
    let sellerId = formData.sellerId || formData.seller;

    // Validate sellerId
    // added by shiva
    if (sellerId && !/^[0-9a-fA-F]{24}$/.test(sellerId)) {
      return res
        .status(400)
        .json({ error: "Invalid seller ObjectId format" });
    } // end here


    // if (!sellerId) {
    //   return res
    //     .status(400)
    //     .json({ error: "Missing seller (customer) ObjectId" });
    // }

    // Optionally, check if sellerId is a valid ObjectId
    // if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
    //   return res.status(400).json({ error: "Invalid seller ObjectId format" });
    // }

    // Prepare car intake data (map flat form fields into nested step objects expected by model)
    const carIntakeData = {
      vin: formData.vin || "",
      vinDetails: formData.vinDetails || {},
      carDetails: {
        year: parseInt(formData.year) || undefined,
        make: formData.make || undefined,
        model: formData.model || undefined,
        trim: formData.trim || undefined,
        color: formData.color || undefined,
        bodyClass: formData.bodyClass || undefined,
        chassisNo: formData.chassisNo || undefined,
        engine: formData.engine || formData.engineNo || undefined,
        engineVariant: formData.engineVariant || undefined,
        drive: formData.drive || undefined,
        transmission: formData.transmission || undefined,
        scrapYardName: formData.scrapYardName || undefined,
        scrapYardLocation: formData.scrapYardLocation || undefined,
        fuelType: formData.fuelType || undefined,
        keys: (() => {
          const raw =
            formData.keys !== undefined ? formData.keys : formData.hasKeys;
          const v = raw;
          if (typeof v === "boolean") return v;
          if (typeof v === "number") return v === 1;
          if (typeof v === "string") {
            const s = v.trim().toLowerCase();
            return s === "true" || s === "1" || s === "on";
          }
          return undefined;
        })(),
        weight: (() => {
          const w = formData.weight;
          if (w === undefined || w === "") return undefined;

          // Weight is entered by hand; it may not exceed the GVWR of the
          // vehicle class (see utils/vehicleWeight.js).
          const numW = parseFloat(w);

          if (!Number.isNaN(numW)) {
            assertVehicleWeight(numW, formData.vinDetails);
            return String(numW); // Store as string as per schema, but normalized
          }
          return String(w);
        })(),
        dimensions: formData.dimensions || undefined,
        height: toDimension(formData.height),
        width: toDimension(formData.width),
        length: toDimension(formData.length),
        description: formData.description || undefined,
        carDetailsUploadedBy: req.user?._id,
      },

      imagesStep: (() => {
        const defaults = {
          image1: undefined,
          image2: undefined,
          image3: undefined,
          image4: undefined,
          image5: undefined,
          image6: undefined,
          image7: undefined,
          image8: undefined,
          engineImage: undefined,
          bootImage: undefined,
          belowVehicleImage: undefined,
          fullVehicleImage: undefined,
          imageDescription: formData.imageDescription || undefined,
        };
        const incoming = formData.carImages || {};
        const keyMap = {
          carImage1: "image1",
          carImage2: "image2",
          carImage3: "image3",
          carImage4: "image4",
          carImage5: "image5",
          carImage6: "image6",
          carImage7: "image7",
          carImage8: "image8",
          carEngineImage: "engineImage",
          carBootImage: "bootImage",
          belowVehicleImage: "belowVehicleImage",
          fullVehicleImage: "fullVehicleImage",
          imageDescription: "imageDescription",
        };
        Object.keys(keyMap).forEach((inKey) => {
          if (incoming[inKey] !== undefined) {
            defaults[keyMap[inKey]] = normalizeImageValue(incoming[inKey]);
          }
        });
        return defaults;
      })(),

      partDetails: {
        // A1/A2 are always stored as not selected (utils/intakePartExclusions.js)
        parts: applyIntakePartExclusions(
          formData.partDetails?.parts ||
          formData.parts ||
          formData.diagnosis ||
          {}
        ),
        partsDescription:
          formData.partDetails?.partsDescription ||
          formData.partsDescription ||
          undefined,
        partsUploadedBy: req.user?._id,
      },

      price: {
        towingFee: parseOptionalTowingFee(formData.towingFee),
        actualWeight:
          formData.actualWeight !== undefined
            ? parseFloat(formData.actualWeight)
            : undefined,
        ratePerPound:
          formData.ratePerPound !== undefined
            ? parseFloat(formData.ratePerPound)
            : undefined,
        actualPrice:
          formData.actualPrice !== undefined
            ? parseFloat(formData.actualPrice)
            : undefined,
        ourPrice:
          formData.ourPrice !== undefined
            ? parseFloat(formData.ourPrice)
            : undefined,
        customerPrice:
          formData.customerPrice !== undefined
            ? parseFloat(formData.customerPrice)
            : undefined,
        negotiateTo: formData.negotiateTo || undefined,
        finalPrice:
          formData.finalPrice !== undefined
            ? parseFloat(formData.finalPrice)
            : undefined,
        priceDescription: formData.priceDescription || undefined,
        priceUploadedBy: req.user?._id,
      },

      kyc: {
        seller: sellerId || undefined,    // undefined by shiva
        sellingDate: formData.sellingDate || undefined,
        pickupType: formData.pickupType || undefined,
        vehicleSource: formData.vehicleSource || undefined,
        documents: formData.documents || {},
        sellerSignature: formData.sellerSignature || undefined,
        kycDescription: formData.kycDescription || undefined,
        kycUploadedBy: req.user?._id,
      },

      payment: {
        paymentMethod: formData.paymentMethod || undefined,
        paidAmount:
          formData.paidAmount !== undefined
            ? parseFloat(formData.paidAmount)
            : undefined,
        paymentDescription: formData.paymentDescription || undefined,
        paymentBy: req.user?._id,
      },
      seller: sellerId || undefined,    // undefined added by shiva
      manualVinMode: formData.manualVinMode,  // added by shiva
      createdBy: req.user._id,
    };

    // honor frontend-provided status if valid, otherwise compute
    try {
      const enumValues = CarIntake.schema.path("status").enumValues || [];
      if (formData.status && enumValues.includes(formData.status)) {
        carIntakeData.status = formData.status;
      } else {
        carIntakeData.status = computeStatusFrom(carIntakeData);
      }
    } catch (e) {
      carIntakeData.status = computeStatusFrom(carIntakeData);
    }

    carIntakeData.imagesStep.imagesUploadedBy = req.user?._id;

    // If a CarIntake with same VIN already exists, return it instead of creating duplicate
    if (carIntakeData.vin) {
      const existing = await CarIntake.findOne({
        vin: carIntakeData.vin,
      }).populate("createdBy", "first_name last_name email");
      if (existing) {
        return res.status(200).json({
          message: "Car intake already exists",
          carIntake: existing,
        });
      }
    }

    const carIntake = new CarIntake(carIntakeData);
    await carIntake.save();

    const populatedCarIntake = await CarIntake.findById(carIntake._id)
      .populate(
        "kyc.seller",   // added by shiva "kyc."
        "firstName lastName email mobileNo driversLicense description"
      )
      .populate("createdBy", "first_name last_name email");

    res.status(201).json({
      message: "Car intake created successfully",
      carIntake: populatedCarIntake,
    });
  } catch (error) {    // added by shiva
    console.error("CREATE ERROR FULL:", error);

    if (error.errors) {
      Object.keys(error.errors).forEach((key) => {
        console.error(key, "=>", error.errors[key].message);
      });
    }
    // end here

    return res.status(400).json({
      success: false,
      error: "Car intake creation failed",
      details: error.message,
    });
  }
};

// @desc    Get all car intakes
// @route   GET /api/car-intake
// @access  Private
const getCarIntakes = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    // Build filter object
    const filter = { isActive: true, isDeleted: { $ne: true } };
    if (req.query.status) {
      // Support multiple status values. Accept formats:
      // - ?status=kyc-uploaded
      // - ?status=kyc-uploaded,payment-done
      // - ?status=kyc-uploaded&status=payment-done
      const raw = req.query.status;
      let statuses = [];
      if (Array.isArray(raw)) {
        statuses = raw
          .map((s) => String(s || ""))
          .flatMap((s) => s.split(","))
          .map((s) => s.trim())
          .filter(Boolean);
      } else {
        statuses = String(raw)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }

      if (statuses.length === 1) filter.status = statuses[0];
      else if (statuses.length > 1) filter.status = { $in: statuses };
    }
    // Support excluding statuses (e.g. Car Intake List hiding cars already
    // moved to Ready-to-Scrap) at the query layer so the returned page and
    // the total/pages count stay consistent with each other. Only applies
    // when no explicit inclusive status filter was requested above.
    if (!filter.status && req.query.excludeStatus) {
      const raw = req.query.excludeStatus;
      const excludes = Array.isArray(raw)
        ? raw
          .map((s) => String(s || ""))
          .flatMap((s) => s.split(","))
          .map((s) => s.trim())
          .filter(Boolean)
        : String(raw)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      if (excludes.length) filter.status = { $nin: excludes };
    }
    if (req.query.make) {
      // Escaped: a "(" in the make filter used to cause a 500.
      const makeRx = containsRegex(req.query.make);
      if (makeRx) filter.make = makeRx;
    }
    if (req.query.year) {
      filter.year = req.query.year;
    }
    // Support free-text search across vin, make, model, trim and seller fields
    if (req.query.search) {
      const searchTerm = String(req.query.search).trim();
      if (searchTerm.length) {
        const re = new RegExp(
          searchTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "i"
        );

        // Sellers matching the search (name, "first last", email, phone in
        // any format). Intakes reference the Customer collection
        // (kyc.seller); the legacy Seller collection is kept as a fallback.
        let sellerIds = [];
        try {
          const clauses = personSearchClauses(searchTerm);
          if (clauses) {
            const [customers, legacySellers] = await Promise.all([
              Customer.find({ isDeleted: { $ne: true }, $or: clauses }).select("_id").limit(500),
              Seller.find({ $or: clauses }).select("_id").limit(500),
            ]);
            sellerIds = [...(customers || []), ...(legacySellers || [])].map((c) => c._id);
          }
        } catch (e) {
          // ignore seller lookup errors and continue with other fields
          sellerIds = [];
        }

        const orArray = [
          { vin: re },
          { "carDetails.make": re },
          { "carDetails.model": re },
          { "carDetails.trim": re },
        ];
        // Car fields searched word by word, so "Toyota Corolla 2017" finds a
        // 2017 Toyota Corolla: every word must match the VIN, make, model,
        // trim or color, or (a 4-digit word) the year.
        const carWordClause = (word) => {
          const wordRe = new RegExp(escapeRegex(word), "i");
          const alternatives = [
            { vin: wordRe },
            { "carDetails.make": wordRe },
            { "carDetails.model": wordRe },
            { "carDetails.trim": wordRe },
            { "carDetails.color": wordRe },
          ];
          if (/^\d{4}$/.test(word)) alternatives.push({ "carDetails.year": Number(word) });
          return { $or: alternatives };
        };
        const words = normalizeSearch(searchTerm).split(" ").filter(Boolean);
        if (words.length > 1) {
          orArray.push({ $and: words.map(carWordClause) });
        } else if (/^\d{4}$/.test(searchTerm)) {
          orArray.push({ "carDetails.year": Number(searchTerm) });
        }
        if (sellerIds.length) {
          orArray.push({ "kyc.seller": { $in: sellerIds } });
          orArray.push({ seller: { $in: sellerIds } });
        }

        filter.$or = orArray;
      }
    }

    const carIntakes = await CarIntake.find(filter)
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo driversLicense description"
      )
      .populate("createdBy", "first_name last_name email")
      .populate("scrapedBy", "first_name last_name email")
      // Sort by original intake/creation date, not last-modified time — a
      // car edited today (e.g. a status update, KYC save) must not jump
      // ahead of cars intaked more recently but not touched since.
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    // paidAmount is the source of truth for finalPrice: if it was changed
    // outside the app (e.g. directly in the database), sync finalPrice and the
    // transaction amount now and show the corrected value in this response.
    const syncedPaid = await syncPaidAmounts(carIntakes.map((c) => c._id));
    applyPaidAmountsToDocs(carIntakes, syncedPaid);

    const total = await CarIntake.countDocuments(filter);

    res.json({
      carIntakes,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("Get car intakes error:", error);
    res.status(500).json({ error: "Server error" });
  }
};

// @desc    Get single car intake
// @route   GET /api/car-intake/:id
// @access  Private
const getCarIntake = async (req, res) => {
  try {
    // Sync finalPrice + transaction amount from paidAmount before reading.
    await syncPaidAmounts([req.params.id]);

    const carIntake = await CarIntake.findOne({
      _id: req.params.id,
      isDeleted: { $ne: true },
    })
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo signatureImage description"
      )
      .populate("createdBy", "first_name last_name email");

    if (!carIntake) {
      return res.status(404).json({ error: "Car intake not found" });
    }

    // Get related transaction
    const transaction = await Transaction.findOne({ carIntake: carIntake._id });

    // Intake By: intakes started from the VIN lookup were saved without a
    // creator. For those, show the staff member who uploaded the car details
    // (read only; nothing is written here).
    const body = carIntake.toJSON();
    const uploadedBy = body.carDetails?.carDetailsUploadedBy;
    if (!body.createdBy && uploadedBy) {
      const User = require("../models/User.model");
      const user = await User.findById(uploadedBy)
        .select("first_name last_name email")
        .lean();
      if (user) body.createdBy = user;
    }

    res.json({
      carIntake: body,
      transaction,
    });
  } catch (error) {
    console.error("Get car intake error:", error);
    res.status(500).json({ error: "Server error" });
  }
};

// @desc    Update car intake
// @route   PUT /api/car-intake/:id
// @access  Private
const updateCarIntake = async (req, res) => {
  try {
    const { sellerData, transactionData, ...carIntakeData } = req.body;

    // Trim Car Details text; blank required / too-long values and a blank or
    // non-positive paid amount are rejected before anything is saved.
    // Also: part weight / dimensions inventory can accept (Step 3), and no
    // future Date of Selling (Step 5).
    const inputError =
      normalizeCarText(carIntakeData) ||
      weightDecimalsError(carIntakeData.weight, "Weight") ||
      weightDecimalsError(carIntakeData.actualWeight, "Weight") ||
      weightLimitError(carIntakeData.weight, "Weight") ||
      weightLimitError(carIntakeData.actualWeight, "Weight") ||
      carDimensionsError(carIntakeData) ||
      validatePriceNumbers(carIntakeData) ||
      validatePaymentInput(carIntakeData) ||
      validateRequestParts(carIntakeData) ||
      validateSellingDate(carIntakeData.sellingDate);
    if (inputError) {
      return res.status(400).json({ error: inputError });
    }

    const carIntake = await CarIntake.findById(req.params.id);
    if (!carIntake) {
      return res.status(404).json({ error: "Car intake not found" });
    }

    // The Payment step cannot change the price: the amount paid must be the
    // Final Price agreed in the Car Price step (sent in this request, or
    // already saved). Checked before anything is changed or saved.
    const paymentMismatch = paidAmountMismatchError(
      carIntakeData.paidAmount,
      carIntakeData.finalPrice !== undefined ? carIntakeData.finalPrice : carIntake.price?.finalPrice
    );
    if (paymentMismatch) {
      return res.status(400).json({ error: paymentMismatch });
    }

    // Seller is now ObjectId from Customer
    let sellerId = carIntakeData.sellerId || carIntakeData.seller;

    // Validate sellerId if provided
    if (sellerId) {
      if (!/^[0-9a-fA-F]{24}$/.test(sellerId)) {
        return res
          .status(400)
          .json({ error: "Invalid seller ObjectId format" });
      }
      carIntake.seller = sellerId;
      carIntake.kyc = carIntake.kyc || {};
      carIntake.kyc.seller = sellerId;
    }

    // Update car intake: map flat incoming fields into nested model fields and set uploadedBy user
    // Car details
    const cdFields = [
      "year",
      "make",
      "model",
      "trim",
      "color",
      "bodyClass",
      "chassisNo",
      "engine",
      "engineVariant",
      "drive",
      "transmission",
      "scrapYardName",
      "scrapYardLocation",
      "fuelType",
      "keys",
      "weight",
      "dimensions",
      ...DIMENSION_FIELDS,
      "description",
    ];
    let anyCd = false;
    cdFields.forEach((f) => {
      if (carIntakeData[f] !== undefined) {
        carIntake.carDetails = carIntake.carDetails || {};

        if (f === "weight") {
          const w = carIntakeData[f];
          if (w !== "") {
            const numW = parseFloat(w);

            if (!Number.isNaN(numW)) {
              // Checked against the GVWR of the record's vehicle class.
              assertVehicleWeight(numW, carIntake.vinDetails);
              carIntake.carDetails[f] = String(numW);
            } else {
              carIntake.carDetails[f] = w;
            }
          } else {
            carIntake.carDetails[f] = w;
          }
        } else if (DIMENSION_FIELDS.includes(f)) {
          // Blank clears the dimension (dimensions are optional).
          carIntake.carDetails[f] = toDimension(carIntakeData[f]);
        } else {
          carIntake.carDetails[f] = carIntakeData[f];
        }
        anyCd = true;
      }
    });
    if (anyCd) {
      carIntake.carDetails = carIntake.carDetails || {};
      carIntake.carDetails.carDetailsUploadedBy = req.user._id;
    }

    // Images
    if (carIntakeData.carImages) {
      carIntake.imagesStep = carIntake.imagesStep || {};
      const incomingImgs = carIntakeData.carImages || {};
      const keyMap = {
        carImage1: "image1",
        carImage2: "image2",
        carImage3: "image3",
        carImage4: "image4",
        carImage5: "image5",
        carImage6: "image6",
        carImage7: "image7",
        carImage8: "image8",
        carEngineImage: "engineImage",
        carBootImage: "bootImage",
        belowVehicleImage: "belowVehicleImage",
        fullVehicleImage: "fullVehicleImage",
        imageDescription: "imageDescription",
      };
      Object.keys(keyMap).forEach((inKey) => {
        if (incomingImgs[inKey] !== undefined) {
          carIntake.imagesStep[keyMap[inKey]] = normalizeImageValue(
            incomingImgs[inKey]
          );
        }
      });
      carIntake.imagesStep.imagesUploadedBy = req.user._id;
    }

    // Parts
    if (carIntakeData.parts) {
      carIntake.parts = applyIntakePartExclusions(
        Object.assign(carIntake.parts || {}, carIntakeData.parts)
      );
      carIntake.parts.partsUploadedBy = req.user._id;
    }

    // Ensure grouped `partDetails` is also kept in sync with incoming parts
    if (carIntakeData.parts || carIntakeData.partsDescription) {
      carIntake.partDetails = carIntake.partDetails || {};
      // A1/A2 are always stored as not selected (utils/intakePartExclusions.js)
      carIntake.partDetails.parts = applyIntakePartExclusions(
        carIntakeData.partDetails?.parts ||
        carIntakeData.parts ||
        carIntakeData.diagnosis ||
        carIntake.partDetails.parts ||
        {}
      );
      carIntake.partDetails.partsDescription =
        carIntakeData.partDetails?.partsDescription ||
        carIntakeData.partsDescription ||
        carIntake.partDetails.partsDescription;
      carIntake.partDetails.partsUploadedBy = req.user._id;
    }

    // Price
    const priceFields = [
      "actualWeight",
      "ratePerPound",
      "actualPrice",
      "ourPrice",
      "customerPrice",
      "negotiateTo",
      "finalPrice",
      "priceDescription",
    ];
    let anyPrice = false;
    carIntake.price = carIntake.price || {};

    // Optional Towing Fee: strict validation via parseOptionalTowingFee.
    // - Intentionally empty/missing -> resolves to undefined (clears the field).
    // - Invalid supplied value (negative / non-numeric) -> rejected with HTTP 400,
    //   never silently coerced to undefined.
    if (carIntakeData.towingFee !== undefined) {
      let parsedTowingFee;
      try {
        parsedTowingFee = parseOptionalTowingFee(carIntakeData.towingFee);
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      carIntake.price.towingFee = parsedTowingFee;
      anyPrice = true;
    }

    priceFields.forEach((f) => {
      if (carIntakeData[f] !== undefined) {
        carIntake.price[f] = carIntakeData[f];
        anyPrice = true;
      }
    });
    if (anyPrice) {
      carIntake.price = carIntake.price || {};
      carIntake.price.priceUploadedBy = req.user._id;
    }

    // KYC
    const kycFields = [
      "sellingDate",
      "pickupType",
      "vehicleSource",
      "documents",
      "sellerSignature",
      "kycDescription",
    ];
    let anyKyc = false;
    carIntake.kyc = carIntake.kyc || {};
    kycFields.forEach((f) => {
      if (carIntakeData[f] !== undefined) {
        if (f === "documents")
          carIntake.kyc.documents = carIntakeData.documents;
        else carIntake.kyc[f] = carIntakeData[f];
        anyKyc = true;
      }
    });
    if (anyKyc) {
      carIntake.kyc = carIntake.kyc || {};
      carIntake.kyc.kycUploadedBy = req.user._id;
    }

    // Payment
    const payFields = ["paymentMethod", "paidAmount", "paymentDescription"];
    let anyPay = false;
    carIntake.payment = carIntake.payment || {};
    payFields.forEach((f) => {
      if (carIntakeData[f] !== undefined) {
        if (f === "paidAmount")
          carIntake.payment.paidAmount = carIntakeData.paidAmount;
        else if (f === "paymentDescription")
          carIntake.payment.paymentDescription =
            carIntakeData.paymentDescription;
        else carIntake.payment.paymentMethod = carIntakeData.paymentMethod;
        anyPay = true;
      }
    });
    if (anyPay) {
      carIntake.payment = carIntake.payment || {};
      carIntake.payment.paymentBy = req.user._id;
    }

    // Final price and paid amount must always be the same amount, with
    // paidAmount as the source of truth:
    //  - a paid amount in this update also becomes the final price;
    //  - a final price change on an intake that already has a payment also
    //    updates the paid amount.
    const incomingPaidNum = toFiniteAmount(carIntakeData.paidAmount);
    const incomingFinalNum = toFiniteAmount(carIntakeData.finalPrice);
    if (incomingPaidNum !== undefined) {
      carIntake.price = carIntake.price || {};
      carIntake.price.finalPrice = incomingPaidNum;
    } else if (
      incomingFinalNum !== undefined &&
      toFiniteAmount(carIntake.payment?.paidAmount) !== undefined
    ) {
      carIntake.payment.paidAmount = incomingFinalNum;
    }

    // Merge any remaining allowed top-level
    const allowedTopLevel = [
      "vin",
      "vinDetails",
      "status",
      "isActive",
      "createdBy",
      "manualVinMode",   // added by shiva
    ];
    Object.keys(carIntakeData).forEach((k) => {
      if (allowedTopLevel.includes(k)) {
        // If status provided from frontend, only accept if it's in enum
        if (k === "status") {
          try {
            const enumValues = CarIntake.schema.path("status").enumValues || [];
            if (enumValues.includes(carIntakeData.status))
              carIntake.status = carIntakeData.status;
          } catch (e) {
            // ignore
          }
        } else {
          carIntake[k] = carIntakeData[k];
        }
      }
    });

    // Recompute status based on new data and existing record, but do not
    // overwrite a valid status sent by the frontend in this update request.
    try {
      const enumValues = CarIntake.schema.path("status").enumValues || [];
      const merged = Object.assign({}, carIntake.toObject(), {});
      const computed = computeStatusFrom(merged);

      // If frontend provided a valid status in this payload, prefer it.
      if (carIntakeData.status && enumValues.includes(carIntakeData.status)) {
        carIntake.status = carIntakeData.status;
      } else {
        carIntake.status = computed;
      }
    } catch (e) {
      // ignore and keep existing status
    }

    await carIntake.save();

    // Determine incoming payment values from flat payload (if any)
    const incomingPaid =
      carIntakeData.paidAmount !== undefined
        ? carIntakeData.paidAmount
        : carIntakeData.payment && carIntakeData.payment.paidAmount;
    const incomingMethod =
      carIntakeData.paymentMethod !== undefined
        ? carIntakeData.paymentMethod
        : carIntakeData.payment && carIntakeData.payment.paymentMethod;
    const incomingDesc =
      carIntakeData.paymentDescription !== undefined
        ? carIntakeData.paymentDescription
        : carIntakeData.payment && carIntakeData.payment.paymentDescription;

    // Car Intake vehicle purchase: NO tax.
    // The authoritative business amount is carIntake.price.finalPrice and it
    // must remain the exact gross vehicle purchase amount. We therefore create
    // the Transaction with taxRate 0 and amountIsNet false so the Transaction
    // model's tax hook leaves amount === finalPrice, taxAmount === 0 and
    // netAmount === finalPrice (no tax generated / deducted for this flow).
    // NOTE: transaction.netAmount / grossAmount / netAmount-derived values are
    // intentionally NOT used to source the purchase amount.

    // PRESERVED (no longer used): previous tax-sourced amount + net/gross flags.
    // const incomingNetAmount = carIntakeData.netAmount;
    // const incomingTaxAmount = carIntakeData.taxAmount;
    // const incomingTaxRate = carIntakeData.taxRate;
    // ...
    //   const isNet = incomingPaid === undefined; // finalPrice treated as net
    //   taxRate: incomingTaxRate ?? 0.06625,

    const purchaseAmount =
      carIntake.price?.finalPrice ?? incomingPaid ?? 0;

    // If payment details provided and transaction not exists, create one
    if (
      (transactionData ||
        incomingPaid !== undefined ||
        incomingMethod !== undefined) &&
      !(await Transaction.findOne({ carIntake: carIntake._id }))
    ) {
      await new Transaction({
        type: "debit",
        amount: purchaseAmount,
        amountIsNet: false, // finalPrice IS the gross purchase amount
        taxRate: 0, // no tax for Car Intake vehicle purchasing
        paymentMethod: incomingMethod ?? carIntake.payment?.paymentMethod,
        description: incomingDesc ?? carIntake.payment?.paymentDescription,
        carIntake: carIntake._id,
        seller: carIntake.seller,
        status: "completed",
        createdBy: req.user._id,
        ...transactionData,
        // Authoritative no-tax values win over any stray transactionData.
        amount: purchaseAmount,
        amountIsNet: false,
        taxRate: 0,
      }).save();
    }

    // Update transaction if payment details changed
    if (
      transactionData ||
      incomingPaid !== undefined ||
      incomingMethod !== undefined ||
      incomingDesc !== undefined
    ) {
      await Transaction.findOneAndUpdate(
        { carIntake: carIntake._id },
        {
          amount: purchaseAmount,
          amountIsNet: false,
          taxRate: 0,
          paymentMethod: incomingMethod ?? carIntake.payment?.paymentMethod,
          description: incomingDesc ?? carIntake.payment?.paymentDescription,
          ...transactionData,
          // Authoritative no-tax values win over any stray transactionData.
          amount: purchaseAmount,
          amountIsNet: false,
          taxRate: 0,
        }
      );
    }

    const updatedCarIntake = await CarIntake.findById(carIntake._id)
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo driversLicense description"
      )
      .populate("createdBy", "first_name last_name email");

    res.json({
      message: "Car intake updated successfully",
      carIntake: updatedCarIntake,
    });
  } catch (error) {
    console.error("Update car intake error:", error);
    res.status(500).json({
      error: "Server error during update",
      details: error.message,
    });
  }
};

// @desc    Delete car intake
// @route   DELETE /api/car-intake/:id
// @access  Private
const deleteCarIntake = async (req, res) => {
  try {
    const carIntake = await CarIntake.findById(req.params.id);
    if (!carIntake) {
      return res.status(404).json({ error: "Car intake not found" });
    }

    // Soft delete - set isActive to false and mark deleted
    carIntake.isActive = false;
    carIntake.isDeleted = true;
    carIntake.deletedAt = new Date();
    await carIntake.save();

    // Also soft delete related transaction(s)
    await Transaction.updateMany(
      { carIntake: carIntake._id },
      { isActive: false, isDeleted: true, deletedAt: new Date() }
    );

    res.json({ message: "Car intake deleted successfully" });
  } catch (error) {
    console.error("Delete car intake error:", error);
    res.status(500).json({ error: "Server error" });
  }
};

// @desc    Update car intake status
// @route   PATCH /api/car-intake/:id/status
// @access  Private
const updateCarIntakeStatus = async (req, res) => {
  try {
    const { status } = req.body;

    // validate against model enum values
    const enumValues = CarIntake.schema.path("status").enumValues || [];
    if (!enumValues.includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }

    // Scrap statuses only change through the scrap workflow endpoints
    // (ready-to-scrap / move-to-scrapped), which enforce order, roles and
    // element extraction. This generic endpoint must not bypass them.
    if (SCRAP_FLOW_STATUSES.includes(status)) {
      return res.status(400).json({
        error: "Use Car Inventory for Scrap → Ready To Scrap → Move To Scrapped to change scrap statuses.",
      });
    }

    const update = { status };

    const carIntake = await CarIntake.findByIdAndUpdate(req.params.id, update, {
      new: true,
    })
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo driversLicense description"
      )
      .populate("scrapedBy", "first_name last_name email");

    if (!carIntake) {
      return res.status(404).json({ error: "Car intake not found" });
    }

    res.json({
      message: "Status updated successfully",
      carIntake,
    });
  } catch (error) {
    console.error("Update status error:", error);
    res.status(500).json({ error: "Server error" });
  }
};


// ─── Scrap workflow (see services/carScrap.service.js) ──────────────────────

const sendScrapError = (res, error, label) => {
  if (error instanceof carScrap.ScrapFlowError) {
    return res.status(error.statusCode).json({ success: false, message: error.message });
  }
  console.error(`${label} error:`, error);
  return res.status(500).json({ success: false, message: "Server error" });
};

// @desc    Car Inventory for Scrap → Ready To Scrap
// @route   PATCH /api/car-intake/:id/ready-to-scrap
// @access  Admin, Manager
const moveToReadyToScrap = async (req, res) => {
  try {
    const updated = await carScrap.sendToReadyToScrap(req.params.id);
    res.json({ success: true, message: "Car moved to Ready To Scrap", data: updated });
  } catch (error) {
    sendScrapError(res, error, "Ready-to-Scrap");
  }
};

// @desc    Ready To Scrap → Scrapped, saving the extracted elements
// @route   PATCH /api/car-intake/:id/move-to-scrapped
// @body    { elements: [{ elementName, unit, weight, quality, dimensions }], scrapRemarks, removePartIds }
// @access  Scraper, Admin
const moveToScrapped = async (req, res) => {
  try {
    const result = await carScrap.moveToScrapped(req.params.id, req.body || {}, req.user?._id);
    res.json({
      success: true,
      message: "Car moved to Scrapped",
      data: result.car,
      elements: result.elements,
      removedParts: result.removedParts,
    });
  } catch (error) {
    sendScrapError(res, error, "Move To Scrapped");
  }
};

// @desc    Add elements to a car that was scrapped without any (backfill)
// @route   POST /api/car-intake/:id/scrap-elements
// @body    { elements: [...], removePartIds }
// @access  Scraper, Admin
const addScrapElements = async (req, res) => {
  try {
    const result = await carScrap.addElementsToScrappedCar(req.params.id, req.body || {}, req.user?._id);
    res.status(201).json({ success: true, message: "Elements added", elements: result.elements, removedParts: result.removedParts });
  } catch (error) {
    sendScrapError(res, error, "Add scrap elements");
  }
};

// @desc    Extracted elements + parts kept in / removed from inventory
// @route   GET /api/car-intake/:id/scrap-details
// @access  Private
const getScrapDetails = async (req, res) => {
  try {
    res.json({ success: true, data: await carScrap.getScrapDetails(req.params.id) });
  } catch (error) {
    sendScrapError(res, error, "Scrap details");
  }
};


// @desc    Get car intake statistics
// @route   GET /api/car-intake/stats
// @access  Private
const getCarIntakeStats = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    const matchStage = { isActive: true };
    if (startDate || endDate) {
      matchStage.createdAt = {};
      if (startDate) matchStage.createdAt.$gte = new Date(startDate);
      if (endDate) matchStage.createdAt.$lte = new Date(endDate);
    }

    const stats = await CarIntake.aggregate([
      { $match: matchStage },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          totalValue: { $sum: "$finalPrice" },
          averageValue: { $avg: "$finalPrice" },
        },
      },
    ]);

    const totalCount = await CarIntake.countDocuments(matchStage);
    const totalValue = await CarIntake.aggregate([
      { $match: matchStage },
      { $group: { _id: null, total: { $sum: "$finalPrice" } } },
    ]);

    res.json({
      stats,
      summary: {
        totalCount,
        totalValue: totalValue[0]?.total || 0,
      },
    });
  } catch (error) {
    console.error("Get stats error:", error);
    res.status(500).json({ error: "Server error" });
  }
};

// @desc    Render payment slip for a car intake
// @route   GET /api/car-intake/:id/print-payment
// @access  Private
const printPaymentSlip = async (req, res) => {
  try {
    const id = req.params.id;
    // Sync finalPrice + transaction amount from paidAmount before printing.
    await syncPaidAmounts([id]);
    const carIntake = await CarIntake.findOne({
      _id: id,
      isDeleted: { $ne: true },
    })
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo signatureImage description"
      )
      .populate("createdBy", "first_name last_name email");

    if (!carIntake) return res.status(404).send("Car intake not found");

    // Find latest active transaction for this car intake
    const transaction = await Transaction.findOne({
      carIntake: carIntake._id,
      isActive: true,
    })
      .sort({ createdAt: -1 })
      .populate("createdBy", "first_name last_name email");

    // Try to find an existing PaymentSlip for this car intake (prefer most recent)
    let paymentSlipDoc = null;
    try {
      const PaymentSlipModel = require("../models/PaymentSlip.model");
      paymentSlipDoc = await PaymentSlipModel.findOne({
        carIntake: carIntake._id,
      })
        .sort({ createdAt: -1 })
        .populate("transaction")
        .populate("createdBy", "first_name last_name email");

      // If no slip exists, create one now using current carIntake + transaction data
      if (!paymentSlipDoc) {
        const PaymentSlipModelInst = PaymentSlipModel;

        // Build slip snapshot data.
        // Car Intake vehicle purchase: NO tax. finalPrice IS the actual gross
        // vehicle purchase amount; no gross = finalPrice / (1 - taxRate)
        // derivation is performed.
        // PRESERVED (no longer used): previous net/gross/tax derivation.
        // const finalPrice = carIntake.price?.finalPrice || 0;
        // const netAmount = finalPrice;
        // const taxRate = (transaction && transaction.taxRate) || carIntake.taxRate || 0.06625;
        // const grossAmount = netAmount / (1 - taxRate);
        // const taxAmount = grossAmount - netAmount;
        const slipPurchaseAmount = carIntake.price?.finalPrice || 0;

        const slipData = {
          amount: slipPurchaseAmount,
          grossAmount: slipPurchaseAmount,
          netAmount: slipPurchaseAmount,
          taxRate: 0,
          taxAmount: 0,
          paymentMethod:
            (transaction && transaction.paymentMethod) ||
            carIntake.payment?.paymentMethod,
          paymentDescription:
            (transaction && transaction.description) ||
            carIntake.payment?.paymentDescription,
          carSnapshot: carIntake.toObject(),
          transactionSnapshot: transaction ? transaction.toObject() : null,
        };

        const created = await PaymentSlipModelInst.create({
          carIntake: carIntake._id,
          transaction: transaction?._id,
          slipData,
          // store explicit snapshot fields so queries can read them directly
          paymentMethod: slipData.paymentMethod,
          grossAmount:
            Math.round((slipPurchaseAmount + Number.EPSILON) * 100) / 100,
          netAmount:
            Math.round((slipPurchaseAmount + Number.EPSILON) * 100) / 100,
          taxRate: 0,
          taxAmount: 0,
          paymentDate: transaction?.createdAt || new Date(),
          createdBy: req.user?._id,
        });

        // re-fetch populated doc
        paymentSlipDoc = await PaymentSlipModelInst.findById(created._id)
          .populate("transaction")
          .populate("createdBy", "first_name last_name email");
      }
    } catch (e) {
      // PaymentSlip model not available or population failed - ignore
      console.warn("PaymentSlip creation/check failed:", e && e.message);
      paymentSlipDoc = null;
    }

    // Load logo as base64 data URI so templates / PDF renderers always have the image
    let logoDataUri = null;
    try {
      const logoPath = path.join(__dirname, "..", "assets", "logo-sm1.png");
      if (fs.existsSync(logoPath)) {
        const buf = fs.readFileSync(logoPath);
        const b64 = buf.toString("base64");
        logoDataUri = `data:image/png;base64,${b64}`;
      }
    } catch (e) {
      // ignore logo read errors
      console.warn("Could not read logo for payment slip:", e && e.message);
      logoDataUri = null;
    }

    // compute padded slip string if paymentSlip found
    const slipPadded =
      paymentSlipDoc && paymentSlipDoc.slipNumber
        ? String(paymentSlipDoc.slipNumber).padStart(7, "0")
        : null;

    // Vehicle Purchase Amount = the actual gross vehicle purchase amount.
    // Source of truth is carIntake.price.finalPrice; fall back only if absent.
    // Never use a tax-derived value (transaction.netAmount / grossAmount) for P.
    const purchaseAmount =
      carIntake.price?.finalPrice ??
      paymentSlipDoc?.netAmount ??
      transaction?.amount ??
      0;

    const data = {
      carIntake,
      transaction,
      paymentSlip: paymentSlipDoc,
      slipPadded,
      generatedAt: new Date(),
      generatedBy: req.user
        ? { id: req.user._id, name: req.user.first_name || req.user.name || "" }
        : null,
      // Prefer inline base64 logo when available; otherwise template will fall back to /assets/logo-sm1.png
      logoSrc: logoDataUri || "/assets/logo-sm1.png",
      adjustedEntryFee: (await EntryFee.findOne().sort({ createdAt: -1 }))?.entryFee || 2.0,
      purchaseAmount,
      towingFee: readTowingFee(carIntake.price?.towingFee),
    };

    // If client requests PDF or raw HTML, we can extend later. For now render HTML
    return res.render("paymentSlip.njk", data);
  } catch (err) {
    console.error("Print payment slip error:", err);
    return res
      .status(500)
      .json({ error: "Server error rendering payment slip" });
  }
};

// @desc    Print combined documents (receipt + title certificate)
// @route   GET /api/car-intake/:id/print-all-documents
// @access  Private
const printAllDocuments = async (req, res) => {
  try {
    const id = req.params.id;
    // Sync finalPrice + transaction amount from paidAmount before printing.
    await syncPaidAmounts([id]);
    const carIntake = await CarIntake.findOne({
      _id: id,
      isDeleted: { $ne: true },
    })
      .populate(
        "kyc.seller",
        "firstName lastName email mobileNo signatureImage description"
      )
      .populate("createdBy", "first_name last_name email");

    if (!carIntake) return res.status(404).send("Car intake not found");

    // Find latest active transaction for this car intake
    const transaction = await Transaction.findOne({
      carIntake: carIntake._id,
      isActive: true,
    })
      .sort({ createdAt: -1 })
      .populate("createdBy", "first_name last_name email");

    // Try to find an existing PaymentSlip for this car intake (prefer most recent)
    let paymentSlipDoc = null;
    try {
      const PaymentSlipModel = require("../models/PaymentSlip.model");
      paymentSlipDoc = await PaymentSlipModel.findOne({
        carIntake: carIntake._id,
      })
        .sort({ createdAt: -1 })
        .populate("transaction")
        .populate("createdBy", "first_name last_name email");

      // If no slip exists, create one now using current carIntake + transaction data
      if (!paymentSlipDoc) {
        const PaymentSlipModelInst = PaymentSlipModel;

        // Build slip snapshot data.
        // Car Intake vehicle purchase: NO tax. finalPrice IS the actual gross
        // vehicle purchase amount; no gross = finalPrice / (1 - taxRate)
        // derivation is performed.
        // PRESERVED (no longer used): previous net/gross/tax derivation.
        // const finalPrice = carIntake.price?.finalPrice || 0;
        // const netAmount = finalPrice;
        // const taxRate = (transaction && transaction.taxRate) || carIntake.taxRate || 0.06625;
        // const grossAmount = netAmount / (1 - taxRate);
        // const taxAmount = grossAmount - netAmount;
        const slipPurchaseAmount = carIntake.price?.finalPrice || 0;

        const slipData = {
          amount: slipPurchaseAmount,
          grossAmount: slipPurchaseAmount,
          netAmount: slipPurchaseAmount,
          taxRate: 0,
          taxAmount: 0,
          paymentMethod:
            (transaction && transaction.paymentMethod) ||
            carIntake.payment?.paymentMethod,
          paymentDescription:
            (transaction && transaction.description) ||
            carIntake.payment?.paymentDescription,
          carSnapshot: carIntake.toObject(),
          transactionSnapshot: transaction ? transaction.toObject() : null,
        };

        const created = await PaymentSlipModelInst.create({
          carIntake: carIntake._id,
          transaction: transaction?._id,
          slipData,
          // store explicit snapshot fields so queries can read them directly
          paymentMethod: slipData.paymentMethod,
          grossAmount:
            Math.round((slipPurchaseAmount + Number.EPSILON) * 100) / 100,
          netAmount:
            Math.round((slipPurchaseAmount + Number.EPSILON) * 100) / 100,
          taxRate: 0,
          taxAmount: 0,
          paymentDate: transaction?.createdAt || new Date(),
          createdBy: req.user?._id,
        });

        // re-fetch populated doc
        paymentSlipDoc = await PaymentSlipModelInst.findById(created._id)
          .populate("transaction")
          .populate("createdBy", "first_name last_name email");
      }
    } catch (e) {
      // PaymentSlip model not available or population failed - ignore
      console.warn("PaymentSlip creation/check failed:", e && e.message);
      paymentSlipDoc = null;
    }

    // Load logo as base64 data URI so templates / PDF renderers always have the image
    let logoDataUri = null;
    try {
      const logoPath = path.join(__dirname, "..", "assets", "logo-sm1.png");
      if (fs.existsSync(logoPath)) {
        const buf = fs.readFileSync(logoPath);
        const b64 = buf.toString("base64");
        logoDataUri = `data:image/png;base64,${b64}`;
      }
    } catch (e) {
      // ignore logo read errors
      console.warn("Could not read logo for payment slip:", e && e.message);
      logoDataUri = null;
    }

    // Handle documents - collect all available documents
    // Priority order: Title Certificate, DL Document, Physical Paper
    const documents = [];
    const docPriorities = [
      { key: "titleCertificate", title: "Title Certificate" },
      { key: "driversLicense", title: "Driver's License" },
      { key: "physicalPaper", title: "Physical Paper" },
    ];

    try {
      const docs = carIntake?.kyc?.documents || {};

      for (const { key, title } of docPriorities) {
        let docPath = docs[key];
        if (docPath) {
          // Extract filename from path (could be URL, /uploads/filename.jpg or just filename.jpg)
          let filename = docPath;
          // Robust extraction: get everything after the last 'uploads/'
          if (filename.includes("uploads/")) {
            filename = filename.substring(filename.lastIndexOf("uploads/") + 8);
          } else if (filename.includes("/")) {
            // If just a path without 'uploads/', try basename
            filename = path.basename(filename);
          }

          const filePath = path.join(UPLOAD_DIR, filename);

          // Check if file exists before attempting to read
          if (fs.existsSync(filePath)) {
            try {
              const buf = fs.readFileSync(filePath);
              const ext = path.extname(filename).toLowerCase();

              // Determine MIME type based on extension
              const mimeTypes = {
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".png": "image/png",
                ".gif": "image/gif",
                ".webp": "image/webp",
              };

              const mimeType = mimeTypes[ext] || "image/jpeg";
              const b64 = buf.toString("base64");
              const dataUri = `data:${mimeType};base64,${b64}`;

              documents.push({
                title: title,
                dataUri: dataUri,
              });
            } catch (readErr) {
              console.warn(
                `Failed to read document ${filename}:`,
                readErr.message
              );
            }
          } else {
            // File not found - silently skip
            console.warn(
              `Document file not found: ${filePath} for car intake ${id}`
            );
          }
        }
      }
    } catch (e) {
      // Silently handle any errors - just log for debugging
      console.warn(
        "Could not read documents for combined print:",
        e && e.message
      );
    }

    // compute padded slip string if paymentSlip found
    const slipPadded =
      paymentSlipDoc && paymentSlipDoc.slipNumber
        ? String(paymentSlipDoc.slipNumber).padStart(7, "0")
        : null;

    // Vehicle Purchase Amount = the actual gross vehicle purchase amount.
    // Source of truth is carIntake.price.finalPrice; fall back only if absent.
    // Never use a tax-derived value (transaction.netAmount / grossAmount) for P.
    const purchaseAmount =
      carIntake.price?.finalPrice ??
      paymentSlipDoc?.netAmount ??
      transaction?.amount ??
      0;

    const data = {
      carIntake,
      transaction,
      paymentSlip: paymentSlipDoc,
      slipPadded,
      generatedAt: new Date(),
      generatedBy: req.user
        ? { id: req.user._id, name: req.user.first_name || req.user.name || "" }
        : null,
      // Prefer inline base64 logo when available; otherwise template will fall back to /assets/logo-sm1.png
      logoSrc: logoDataUri || "/assets/logo-sm1.png",
      documents, // Array of { title, dataUri }
      adjustedEntryFee: (await EntryFee.findOne().sort({ createdAt: -1 }))?.entryFee || 2.0,
      purchaseAmount,
      towingFee: readTowingFee(carIntake.price?.towingFee),
    };

    // Render combined template
    return res.render("combinedDocuments.njk", data);
  } catch (err) {
    console.error("Print all documents error:", err);
    return res.status(500).json({ error: "Server error rendering documents" });
  }
};

// @desc    Bulk upload car intakes from Excel
// @route   POST /api/car-intake/bulk-upload
// @access  Private
const bulkUploadCarIntakes = async (req, res) => {
  try {
    const { fileUrl } = req.body;

    if (!fileUrl) {
      return res.status(400).json({ error: "No file URL provided" });
    }

    // Extract filename from URL (e.g., "/uploads/filename.xlsx" -> "filename.xlsx")
    const filename = fileUrl.replace(/^\/uploads\//, "");

    // Construct file path
    const filePath = path.join(UPLOAD_DIR, filename);

    // Check if file exists
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "File not found" });
    }

    // Read the Excel file
    const workbook = xlsx.readFile(filePath);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data = xlsx.utils.sheet_to_json(worksheet);

    if (!data || data.length === 0) {
      return res.status(400).json({ error: "Excel file is empty" });
    }

    const results = {
      successful: [],
      failed: [],
      skipped: [],
    };

    // Collect all VINs from the Excel file
    const vinsToCheck = data
      .map((row, i) => {
        const vin = row.vin || row.VIN;
        return vin ? vin.toString().trim().toUpperCase() : null;
      })
      .filter(Boolean);

    // Check for existing VINs in bulk
    const existingVins = await CarIntake.find({
      vin: { $in: vinsToCheck },
    })
      .select("vin")
      .lean();

    const existingVinSet = new Set(existingVins.map((v) => v.vin));

    // Array to hold valid car intakes for bulk insert
    const carIntakesToInsert = [];

    // Process each row
    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const rowNumber = i + 2; // +2 because Excel rows start at 1 and first row is header

      try {
        // Extract and normalize data from row
        const make = row.Make || row.make;
        const model = row.Modal || row.Model || row.model;
        const year = row.Year || row.year;
        const trim = row.trim || row.Trim;
        const vin = row.vin || row.VIN;
        const color = row.color || row.Color;
        const bodyClass =
          row["Boday Class"] || row["Body Class"] || row.bodyClass;
        const engine = row.Engine || row.engine;
        const transmission = row.Transmission || row.transmission;
        const drive = row.Drive || row.drive;
        const fuelType = row["Fuel type"] || row["Fuel Type"] || row.fuelType;
        const where = row.Where || row.where || row.Location;
        const keys = row.Keys || row.keys;
        const dateIn = row["date In"] || row["Date In"] || row.dateIn;

        // Validate required fields - only VIN is required
        if (!vin) {
          results.skipped.push({
            row: rowNumber,
            reason: "Missing required field: VIN",
            data: row,
          });
          continue;
        }

        const normalizedVin = vin.toString().trim().toUpperCase();

        // Check if VIN already exists
        if (existingVinSet.has(normalizedVin)) {
          results.skipped.push({
            row: rowNumber,
            reason: "VIN already exists",
            vin: normalizedVin,
          });
          continue;
        }

        // Parse keys field (accept various formats)
        let hasKeys = undefined;
        if (keys !== undefined && keys !== null && keys !== "") {
          const keysStr = keys.toString().trim().toLowerCase();
          hasKeys =
            keysStr === "yes" ||
            keysStr === "true" ||
            keysStr === "1" ||
            keysStr === "on";
        }

        // Parse drive field and validate
        let parsedDrive = undefined;
        if (drive) {
          const driveStr = drive.toString().trim().toUpperCase();
          const validDriveValues = ["2WD", "4WD", "AWD", "FWD"];
          if (validDriveValues.includes(driveStr)) {
            parsedDrive = driveStr;
          }
        }

        // Parse transmission and validate
        let parsedTransmission = undefined;
        if (transmission) {
          const transStr = transmission.toString().trim();
          const validTransmissionValues = ["Automatic", "Manual"];
          const matchedTrans = validTransmissionValues.find(
            (v) => v.toLowerCase() === transStr.toLowerCase()
          );
          if (matchedTrans) {
            parsedTransmission = matchedTrans;
          }
        }

        // Parse dateIn and use it as createdAt if provided
        let createdAtDate = undefined;
        if (dateIn) {
          try {
            // Handle Excel date serial numbers
            if (typeof dateIn === "number") {
              // Excel stores dates as days since 1900-01-01
              const excelEpoch = new Date(1899, 11, 30);
              createdAtDate = new Date(
                excelEpoch.getTime() + dateIn * 86400000
              );
            } else {
              createdAtDate = new Date(dateIn);
            }

            // Validate the date
            if (isNaN(createdAtDate.getTime())) {
              createdAtDate = undefined;
            }
          } catch (err) {
            createdAtDate = undefined;
          }
        }

        // Prepare car intake data
        const carIntakeData = {
          vin: normalizedVin,
          manualVinMode: req.body.manualVinMode,    // added by shiva
          carDetails: {
            year: year ? parseInt(year) : undefined,
            make: make ? make.toString().trim() : undefined,
            model: model ? model.toString().trim() : undefined,
            trim: trim ? trim.toString().trim() : undefined,
            color: color ? color.toString().trim() : undefined,
            bodyClass: bodyClass ? bodyClass.toString().trim() : undefined,
            engine: engine ? engine.toString().trim() : undefined,
            transmission: parsedTransmission,
            drive: parsedDrive,
            fuelType: fuelType ? fuelType.toString().trim() : undefined,
            keys: hasKeys,
            scrapYardLocation: where ? where.toString().trim() : undefined,
            carDetailsUploadedBy: req.user._id,
          },
          status: "intake",
          createdBy: req.user._id,
        };

        // Add custom createdAt if dateIn was provided and valid
        if (createdAtDate) {
          carIntakeData.createdAt = createdAtDate;
          carIntakeData.updatedAt = createdAtDate;
        }

        // Add to bulk insert array with row number for reference
        carIntakesToInsert.push({
          data: carIntakeData,
          row: rowNumber,
        });
      } catch (error) {
        console.error(`Error processing row ${rowNumber}:`, error);
        results.failed.push({
          row: rowNumber,
          reason: error.message,
          data: row,
        });
      }
    }

    // Perform bulk insert
    if (carIntakesToInsert.length > 0) {
      try {
        const insertedDocs = await CarIntake.insertMany(
          carIntakesToInsert.map((item) => item.data),
          { ordered: false } // Continue inserting even if some fail
        );

        // Map inserted documents to their row numbers
        insertedDocs.forEach((doc, index) => {
          const item = carIntakesToInsert[index];
          const cd = doc.carDetails || {};
          const carDesc =
            [cd.year, cd.make, cd.model].filter(Boolean).join(" ") || "Car";
          results.successful.push({
            row: item.row,
            vin: doc.vin,
            car: carDesc,
            id: doc._id,
          });
        });
      } catch (error) {
        // Handle bulk insert errors
        if (error.name === "MongoBulkWriteError" && error.writeErrors) {
          // Some documents succeeded, some failed
          error.insertedDocs?.forEach((doc, index) => {
            if (doc && doc._id) {
              const item = carIntakesToInsert[index];
              const cd = doc.carDetails || {};
              const carDesc =
                [cd.year, cd.make, cd.model].filter(Boolean).join(" ") || "Car";
              results.successful.push({
                row: item.row,
                vin: doc.vin,
                car: carDesc,
                id: doc._id,
              });
            }
          });

          // Track failed insertions
          error.writeErrors.forEach((writeError) => {
            const item = carIntakesToInsert[writeError.index];
            results.failed.push({
              row: item.row,
              reason:
                writeError.errmsg ||
                writeError.err?.message ||
                "Database insertion failed",
              data: item.data,
            });
          });
        } else {
          // Complete failure
          console.error("Bulk insert error:", error);
          carIntakesToInsert.forEach((item) => {
            results.failed.push({
              row: item.row,
              reason: error.message || "Database insertion failed",
              data: item.data,
            });
          });
        }
      }
    }

    res.status(200).json({
      message: "Bulk upload completed",
      summary: {
        total: data.length,
        successful: results.successful.length,
        failed: results.failed.length,
        skipped: results.skipped.length,
      },
      results,
    });
  } catch (error) {
    console.error("Bulk upload error:", error);

    res.status(500).json({
      error: "Server error during bulk upload",
      details: error.message,
    });
  }
};

// A VIN: 17 letters/digits without I, O or Q (same rule as the rest of the CRM).
const VIN_FORMAT = /^[A-HJ-NPR-Z0-9]{17}$/;

// @desc    Bulk upload scraped car records from Excel (sheet named 'GONE').
//          Only rows whose 'What Happen?' is "Crushed" are imported, as
//          status "scraped"; every other row is skipped with its reason.
// @route   POST /api/car-intake/bulk-upload-scraped
// @access  Private
const bulkUploadScraped = async (req, res) => {
  try {
    const { fileUrl } = req.body;

    if (!fileUrl) {
      return res.status(400).json({ error: "No file URL provided" });
    }

    const filename = fileUrl.replace(/^\/uploads\//, "");
    const filePath = path.join(UPLOAD_DIR, filename);

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "File not found" });
    }

    const workbook = xlsx.readFile(filePath);

    // Find sheet named GONE (case-insensitive)
    const sheetName = workbook.SheetNames.find(
      (n) => String(n || "").toLowerCase() === "gone"
    );

    if (!sheetName) {
      return res.status(400).json({ error: "Sheet 'GONE' not found" });
    }

    const worksheet = workbook.Sheets[sheetName];
    const data = xlsx.utils.sheet_to_json(worksheet, { raw: true });

    if (!data || data.length === 0) {
      return res.status(400).json({ error: "GONE sheet is empty" });
    }

    const results = { successful: [], failed: [], skipped: [] };

    // We'll collect vins to avoid duplicates in import
    const vinsToCheck = data
      .map((row) => {
        const vin = row.vin || row.VIN || row.VIN_NUMBER || row["VIN"];
        return vin ? String(vin).trim().toUpperCase() : null;
      })
      .filter(Boolean);

    const existing = await CarIntake.find({ vin: { $in: vinsToCheck } })
      .select("vin")
      .lean();
    const existingSet = new Set(existing.map((d) => d.vin));
    const sheetVins = new Set(); // VINs already queued from this sheet

    const toInsert = [];

    for (let i = 0; i < data.length; i++) {
      const row = data[i];
      const rowNumber = i + 2;
      try {
        // Only crushed cars are imported (this import is for the scraper):
        // 'What Happen?' must be exactly "Crushed" (letter case and extra
        // spaces ignored). Sold, Towed, empty and anything else is skipped.
        const what =
          row["What Happen?"] ??
          row["What Happend?"] ??
          row["What Happened?"] ??
          row.what ??
          row.what_happen ??
          row.what_happend ??
          row.what_happened;
        const whatText = what === undefined || what === null ? "" : String(what).trim();
        if (whatText.toLowerCase() !== "crushed") {
          results.skipped.push({
            row: rowNumber,
            reason: whatText
              ? `What Happen? is '${whatText}': only 'Crushed' rows are imported`
              : "What Happen? is empty: only 'Crushed' rows are imported",
          });
          continue;
        }
        const statusForRow = "scraped";

        // VIN required, in the 17-character VIN format used across the CRM
        // (letters and digits, no I, O or Q).
        const vin = row.vin ?? row.VIN ?? row.VIN_NUMBER;
        if (vin === undefined || vin === null || String(vin).trim() === "") {
          results.skipped.push({ row: rowNumber, reason: "Missing VIN" });
          continue;
        }

        const normalizedVin = String(vin).trim().toUpperCase();
        if (!VIN_FORMAT.test(normalizedVin)) {
          results.skipped.push({
            row: rowNumber,
            reason: `Invalid VIN '${String(vin).trim()}': must be 17 letters/digits (no I, O or Q)`,
          });
          continue;
        }
        if (existingSet.has(normalizedVin)) {
          results.skipped.push({ row: rowNumber, reason: "VIN exists" });
          continue;
        }
        // The same VIN twice in the sheet: only the first row is added.
        if (sheetVins.has(normalizedVin)) {
          results.skipped.push({ row: rowNumber, reason: "Duplicate VIN in the sheet" });
          continue;
        }

        // Date in maps to createdAt
        let createdAt = undefined;
        const dateIn =
          row["Date in"] ||
          row["date In"] ||
          row["Date In"] ||
          row.dateIn ||
          row["Date In "] ||
          row["DateIn"];
        if (dateIn) {
          if (typeof dateIn === "number") {
            const excelEpoch = new Date(1899, 11, 30);
            createdAt = new Date(excelEpoch.getTime() + dateIn * 86400000);
          } else {
            const dt = new Date(dateIn);
            if (!isNaN(dt.getTime())) createdAt = dt;
          }
        }

        // Date maps to scrapDate
        let scrapDate = undefined;
        const dateField =
          row.Date || row.date || row["Date "] || row["Scrap Date"];
        if (dateField) {
          if (typeof dateField === "number") {
            const excelEpoch = new Date(1899, 11, 30);
            scrapDate = new Date(excelEpoch.getTime() + dateField * 86400000);
          } else {
            const dt = new Date(dateField);
            if (!isNaN(dt.getTime())) scrapDate = dt;
          }
        }

        // Year: optional, but when given it must be a whole number.
        const yearRaw = row.Year ?? row.year;
        let year;
        if (yearRaw !== undefined && yearRaw !== null && String(yearRaw).trim() !== "") {
          const yearText = String(yearRaw).trim();
          if (!/^\d{4}$/.test(yearText)) {
            results.skipped.push({ row: rowNumber, reason: `Year '${yearText}' must be a 4-digit number` });
            continue;
          }
          year = Number(yearText);
        }

        // Text columns: trimmed; blank = not given. Too long = row skipped.
        const cell = (...keys) => {
          for (const k of keys) {
            const v = row[k];
            if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
          }
          return undefined;
        };
        const carDetails = {
          year,
          make: cell("Make", "make"),
          model: cell("Model", "model"),
          trim: cell("Trim", "trim"),
          color: cell("Color", "color"),
          // Yard / Location from the sheet ("Yard" / "Location" headers or the
          // older "Scrap Yard" ones); blank = the defaults Autohub / New Jersey.
          scrapYardName: cell("Yard", "Scrap Yard", "scrapYardName") || "Autohub",
          scrapYardLocation: cell("Location", "Scrap Yard Location", "scrapYardLocation") || "New Jersey",
          carDetailsUploadedBy: req.user?._id,
        };
        const tooLong = Object.keys(CAR_TEXT_LIMITS).find(
          (k) => typeof carDetails[k] === "string" && carDetails[k].length > CAR_TEXT_LIMITS[k]
        );
        if (tooLong) {
          results.skipped.push({
            row: rowNumber,
            reason: `${{ scrapYardName: "Yard", scrapYardLocation: "Location" }[tooLong] || CAR_TEXT_LABELS[tooLong] || tooLong} can be at most ${CAR_TEXT_LIMITS[tooLong]} characters`,
          });
          continue;
        }

        // The car record for this row. (A bad revert, bd513df, replaced this
        // with printPaymentSlip's render block: every row then failed with
        // "transaction is not defined" and the import saved nothing.)
        const doc = {
          vin: normalizedVin,
          carDetails,
          status: statusForRow,
          scrapDate,
          createdBy: req.user?._id,
        };

        // Only set scrapedBy when the status is 'scraped'
        if (statusForRow === "scraped") {
          doc.scrapedBy = req.user?._id;
        }

        if (createdAt) {
          doc.createdAt = createdAt;
          doc.updatedAt = createdAt;
        }

        // Check the record against the model first: insertMany (unordered)
        // silently drops documents that fail validation, so a bad row would
        // otherwise vanish without being reported.
        const invalid = new CarIntake(doc).validateSync();
        if (invalid) {
          const first = Object.values(invalid.errors || {})[0];
          results.failed.push({ row: rowNumber, reason: first?.message || invalid.message });
          continue;
        }

        toInsert.push({ data: doc, row: rowNumber });
        sheetVins.add(normalizedVin);
      } catch (err) {
        console.error(`Error processing GONE row ${rowNumber}:`, err);
        results.failed.push({ row: rowNumber, reason: err.message });
      }
    }

    if (toInsert.length > 0) {
      // Saved docs are matched to their row by VIN (unique within the sheet),
      // never by position. Every queued row ends up in successful or failed.
      const rowByVin = new Map(toInsert.map((t) => [t.data.vin, t.row]));
      const addSaved = (docs) =>
        (docs || []).forEach((d) => {
          results.successful.push({ row: rowByVin.get(d.vin), vin: d.vin, id: d._id, status: d.status });
        });
      let insertError = null;
      try {
        addSaved(await CarIntake.insertMany(toInsert.map((t) => t.data), { ordered: false }));
      } catch (err) {
        insertError = err;
        if (err.name === "MongoBulkWriteError" && err.writeErrors) {
          addSaved(err.insertedDocs);
        } else {
          console.error("Bulk insert GONE error:", err);
        }
      }
      const savedVins = new Set(results.successful.map((s) => s.vin));
      toInsert.forEach((t) => {
        if (savedVins.has(t.data.vin)) return;
        const we = insertError?.writeErrors?.find((w) => w.err?.op?.vin === t.data.vin);
        results.failed.push({
          row: t.row,
          reason: we?.errmsg || we?.err?.errmsg || insertError?.message || "Not saved",
        });
      });
    }

    // Cars added per status: scraped (Crushed), sold, towed, intake.
    const byStatus = {};
    results.successful.forEach((s) => {
      byStatus[s.status] = (byStatus[s.status] || 0) + 1;
    });
    const summary = {
      total: data.length,
      successful: results.successful.length,
      failed: results.failed.length,
      skipped: results.skipped.length,
      byStatus,
    };

    // Nothing added: an error (with the per-row reasons), never "completed".
    if (summary.successful === 0) {
      const parts = [];
      if (summary.skipped) parts.push(`${summary.skipped} skipped`);
      if (summary.failed) parts.push(`${summary.failed} failed`);
      const msg = `No cars were added${parts.length ? ` (${parts.join(", ")})` : ""}. See the row details below.`;
      return res.status(400).json({ error: msg, message: msg, summary, results });
    }

    res.status(200).json({
      message: "Bulk scraped upload completed",
      summary,
      results,
    });
  } catch (error) {
    console.error("Bulk upload scraped error:", error);
    res.status(500).json({
      error: "Server error during bulk upload scraped",
      details: error.message,
    });
  }
};

module.exports = {
  createCarIntake,
  getCarIntakes,
  getCarIntake,
  updateCarIntake,
  deleteCarIntake,
  updateCarIntakeStatus,
  getCarIntakeStats,
  bulkUploadCarIntakes,
  bulkUploadScraped,
  printPaymentSlip,
  printAllDocuments,
  moveToReadyToScrap,     // added by shiva
  moveToScrapped,        // added by shiva
  addScrapElements,
  getScrapDetails,
};
