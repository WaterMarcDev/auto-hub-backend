const express = require("express");
const { getEntryFee, updateEntryFee } = require("../controllers/entryFee.controller");
const { auth, requireAdmin } = require("../middleware/auth");

const router = express.Router();

const { cacheMiddleware } = require("../middleware/cache");

// All routes require a logged-in user.
router.use(auth);

// @route   GET /api/entry-fee
// @desc    Get entry fee setting
// @access  Private (any logged-in user): the Check-In form reads it to fill in
//          the amount, and check-ins are done by staff, not only admins.
//          The cache is cleared whenever the fee is updated.
router.get("/", cacheMiddleware("master:entryFee", 3600), getEntryFee);

// @route   PUT /api/entry-fee
// @desc    Update entry fee setting
// @access  Private/Admin (only an admin can change the fee)
router.put("/", requireAdmin, updateEntryFee);

module.exports = router;
