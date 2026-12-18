// Dates and times on printed invoices.
//
// The invoice is drawn on the server, whose clock zone (UTC on the servers)
// is not the zone the staff see in the CRM. The CRM sends its browser's time
// zone with the print request (?tz=Asia/Kolkata, America/New_York, ...), so the
// printed time matches the time shown in the lists. Without a valid zone the
// business's own zone is used (New Jersey, as for the check-in day).

const DEFAULT_TIME_ZONE = "America/New_York";

/** A valid IANA time zone from the request, else the business zone. */
const resolveTimeZone = (tz) => {
  if (typeof tz !== "string" || !tz.trim() || tz.length > 64) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return DEFAULT_TIME_ZONE;
  }
};

const toDate = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "12/17/2026" in the given zone ("" when there is no date). */
const formatInvoiceDate = (value, tz) => {
  const d = toDate(value);
  return d ? d.toLocaleDateString("en-US", { timeZone: resolveTimeZone(tz) }) : "";
};

/** "12/17/2026 04:15 PM" in the given zone ("" when there is no date). */
const formatInvoiceDateTime = (value, tz) => {
  const d = toDate(value);
  if (!d) return "";
  const timeZone = resolveTimeZone(tz);
  return `${d.toLocaleDateString("en-US", { timeZone })} ${d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", timeZone })}`;
};

/** Adds the invoiceDate / invoiceDateTime filters to a Nunjucks environment. */
const registerDateFilters = (env) => {
  env.addFilter("invoiceDate", formatInvoiceDate);
  env.addFilter("invoiceDateTime", formatInvoiceDateTime);
};

module.exports = {
  DEFAULT_TIME_ZONE,
  resolveTimeZone,
  formatInvoiceDate,
  formatInvoiceDateTime,
  registerDateFilters,
};
