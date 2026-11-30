const axios = require("axios");

// Decode a VIN with NHTSA, using the same rules as the Car Intake VIN step
// (controllers/vin.controller.js getVinDetails), but WITHOUT saving anything:
// no Car Intake draft is created or changed. Used by the Junk Car Request form.
//
//  - 17 letters and digits, no I / O / Q (else "invalid", 400)
//  - NHTSA must decode it to a vehicle (a make); otherwise "invalid" (422)
//  - a VIN that decodes but has NHTSA warnings (e.g. a wrong check digit,
//    which some genuine imported VINs have) is accepted with a warning
//  - NHTSA not reachable / timed out -> "unavailable" (503 / 504)

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/;

const INVALID_FORMAT =
  "Invalid VIN format. VIN must be 17 characters long and contain only valid characters (no I, O or Q).";
const NOT_A_VEHICLE =
  "Invalid VIN: it could not be decoded to a vehicle. Please check the VIN.";

const decodeVin = async (rawVin) => {
  const vin = String(rawVin || "").trim().toUpperCase();
  if (!VIN_PATTERN.test(vin)) {
    return { ok: false, status: 400, reason: "invalid", error: INVALID_FORMAT, vin };
  }

  let response;
  try {
    response = await axios.get(
      `https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvaluesextended/${vin}?format=json`,
      { timeout: 10000, headers: { "User-Agent": "AutoHub-VIN-Decoder/1.0" } }
    );
  } catch (error) {
    const timedOut = error.code === "ETIMEDOUT" || error.code === "ECONNABORTED";
    return {
      ok: false,
      status: timedOut ? 504 : 503,
      reason: "unavailable",
      error: timedOut
        ? "VIN lookup request timed out. Please try again."
        : "VIN service temporarily unavailable. Please try again later.",
      vin,
    };
  }

  const details = response?.data?.Results?.[0];
  if (!details || !String(details.Make || "").trim()) {
    return {
      ok: false,
      status: 422,
      reason: "invalid",
      error: NOT_A_VEHICLE,
      details: details?.ErrorText || undefined,
      vin,
    };
  }

  const errorCodes = String(details.ErrorCode ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  const warning =
    errorCodes.length && !(errorCodes.length === 1 && errorCodes[0] === "0")
      ? details.ErrorText || "The VIN was decoded with warnings."
      : undefined;

  const year = Number.parseInt(details.ModelYear, 10);
  return {
    ok: true,
    vin,
    warning,
    vehicle: {
      year: Number.isInteger(year) ? year : undefined,
      make: String(details.Make || "").trim() || undefined,
      model: String(details.Model || "").trim() || undefined,
      trim: String(details.Trim || "").trim() || undefined,
      bodyClass: String(details.BodyClass || "").trim() || undefined,
    },
  };
};

module.exports = { decodeVin, VIN_PATTERN };
