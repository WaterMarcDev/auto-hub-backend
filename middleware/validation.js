const { body } = require("express-validator");

// Emails are only trimmed and lowercased, the same as User Management
// (controllers/user.controller.js) stores them. normalizeEmail() is not used:
// it removes dots and "+..." from Gmail addresses (staff.sh@gmail.com ->
// staffsh@gmail.com), so a user saved as typed could not log in.
const emailField = () =>
  body("email")
    .trim()
    .isEmail()
    .withMessage("Please provide a valid email")
    .toLowerCase();

const registerValidation = [
  body("first_name")
    .trim()
    .notEmpty()
    .withMessage("First name is required")
    .isLength({ min: 2, max: 50 })
    .withMessage("First name must be between 2 and 50 characters"),

  body("last_name")
    .trim()
    .notEmpty()
    .withMessage("Last name is required")
    .isLength({ min: 2, max: 50 })
    .withMessage("Last name must be between 2 and 50 characters"),

  emailField(),

  body("password")
    .isLength({ min: 6, max: 64 })
    .withMessage("Password must be 6 to 64 characters long")
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage(
      "Password must contain at least one lowercase letter, one uppercase letter, and one number"
    ),

  body("role")
    .optional()
    .isIn(["admin", "staff"])
    .withMessage("Role must be either admin or staff"),
];

const loginValidation = [
  emailField(),

  body("password").notEmpty().withMessage("Password is required"),
];

module.exports = {
  registerValidation,
  loginValidation,
};
