const express = require("express");
const router = express.Router();
const { auth } = require("../middleware/auth");
const { getVinDetails, decodeVinOnly } = require("../controllers/vin.controller");

// @route   GET /api/vin/decode/:vinNumber
// @desc    Decode a VIN only (same checks as Car Intake); saves nothing.
//          Used by the Junk Car Request form.
// @access  Private
router.get("/decode/:vinNumber", auth, decodeVinOnly);

// @route   GET /api/vin/:vinNumber
// @desc    Get VIN details by VIN number (URL parameter)
// @access  Private
router.get("/:vinNumber", auth, getVinDetails);

module.exports = router;
