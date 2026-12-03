const mongoose = require("mongoose");

const partSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Part name is required"],
      trim: true,
    },
    shortName: {
      type: String,
      trim: true,
    },
    // Part code 001, 002, ... in alphabetical order of the part names, set
    // automatically and re-arranged when a part is added, renamed or deleted.
    // Searching the code finds the part and all its inventory items
    // (utils/partCode.js).
    code: {
      type: String,
      trim: true,
      uppercase: true,
    },

    // Added by shiva
    category: {
      type: String,
      trim: true,
      default: "Uncategorized",
    },
    // end here
    unit: {
      type: String,
      trim: true,
    },
    weight: {
      type: Number,
    },
    dimensions: {
      type: String,
      trim: true,
    },
    image: {
      type: String,
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    // Soft delete flag and timestamp
    deleted: {
      type: Boolean,
      default: false,
    },
    // Compatibility: isDeleted alias
    isDeleted: {
      type: Boolean,
      default: false,
    },
    deletedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
  }
);

// No two parts can ever have the same code (parts without a code are fine).
partSchema.index({ code: 1 }, { unique: true, sparse: true });

const Part = mongoose.model("Part", partSchema);

module.exports = Part;
