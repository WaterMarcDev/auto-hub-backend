const mongoose = require("mongoose");
const Tag = require("../models/Tag.model");




const connectDB = async () => {
  try {
    const conn = await mongoose.connect(
      process.env.MONGODB_URI || "mongodb://localhost:27017/test",
      {
        // These options are no longer needed in newer versions of mongoose
        // but keeping them for compatibility
      }
    );


    mongoose.connection.once("open", async () => {
      await Tag.syncIndexes();
    });


    console.log(`MongoDB Connected: ${conn.connection.host}`);

    // Master part codes (001, 002, ...) are checked to be in alphabetical
    // order and fixed if not. In the background, so a problem here never
    // stops the server; it is retried whenever the part list loads.
    require("../utils/partCode")
      .renumberPartCodes()
      .catch((err) => console.error("Part codes: could not assign:", err.message));

  } catch (error) {
    console.error("Error connecting to MongoDB:", error.message);
    process.exit(1);
  }
};

module.exports = connectDB;
