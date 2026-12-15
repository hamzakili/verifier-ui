/**
 * User-facing labels for bulk verification jobs ("display names").
 *
 * The internal identifiers are untouched: the job id (UUID), `job_name` (used in export and
 * download file names) and the job folder name `Job_YYYYMMDD_NNN` (the folder's identity in
 * "My Verification Files"). `display_name` is only what people read, and can be renamed.
 *
 * Priority: 1. a name the user typed; 2. the uploaded file name ("customer_leads.csv" ->
 * "Customer Leads – December 14"); 3. "Email Verification – December 15, 2026" when the file name
 * is generic (export.csv, Book1.csv, leads.csv …) or missing.
 */

export const MAX_DISPLAY_NAME = 120;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DASH = '–'; // en dash

// File names that say nothing about the list (compared after removing digits and copy markers).
const GENERIC = new Set([
  'file', 'files', 'upload', 'uploads', 'uploaded', 'export', 'exports', 'exported', 'download', 'downloads', 'data', 'dataset',
  'list', 'lists', 'email', 'emails', 'email list', 'emails list', 'mail list', 'mailing list', 'leads', 'lead', 'lead list', 'leads list',
  'contacts', 'contact', 'contact list', 'contacts list', 'untitled', 'book', 'sheet', 'workbook', 'spreadsheet', 'test', 'import', 'csv',
  'document', 'new', 'copy', 'output', 'input', 'results', 'result', 'temp', 'tmp', 'final', 'verify', 'verification', 'verified',
  'email verification', 'records', 'addresses', 'email addresses', 'report',
]);
const NOISE = new Set(['copy', 'final', 'new', 'of']);

const monthDay = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;

function toDate(value) {
  const d = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isFinite(d.getTime()) ? d : new Date();
}

/** Trim, collapse whitespace, drop control characters. */
export function cleanDisplayName(raw) {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "customer_leads-2026-12-14 (1).csv" -> "Customer Leads"; null when the name is generic or empty. */
export function humanizeFilename(filename) {
  let base = String(filename ?? '').split(/[\\/]/).pop() || '';
  base = base.replace(/(\.(csv|txt|tsv|xlsx?|json))+$/i, '');
  base = base.replace(/\(\d+\)/g, ' '); // "(1)" copy markers
  base = base.replace(/\d{4}[-_. ]\d{1,2}[-_. ]\d{1,2}|\d{1,2}[-_. ]\d{1,2}[-_. ]\d{4}/g, ' '); // 2026-12-14, 14.12.2026
  base = base.replace(/([a-z])([A-Z])/g, '$1 $2'); // camelCase -> camel Case
  const words = base
    .split(/[\s_\-.+,;]+/)
    .filter(Boolean)
    .filter((w) => !/^\d{4,}$/.test(w)); // years / compact dates / timestamps: 2026, 20261214, 1734567890
  const meaningful = words.filter((w) => !NOISE.has(w.toLowerCase()));
  const key = meaningful.map((w) => w.toLowerCase().replace(/\d+$/, '')).filter(Boolean).join(' ');
  if (!key || key.length < 2 || GENERIC.has(key)) return null;
  const titled = meaningful.map((w) => (w === w.toLowerCase() ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(' ');
  return titled.slice(0, 80).trim() || null;
}

/** "Email Verification – December 15, 2026" */
export function fallbackDisplayName(date = new Date()) {
  const d = toDate(date);
  return `Email Verification ${DASH} ${monthDay(d)}, ${d.getFullYear()}`;
}

/** Display name for a NEW job: custom name > file name > dated fallback. */
export function displayNameFor({ customName, sourceFilename, date = new Date() } = {}) {
  const custom = cleanDisplayName(customName);
  if (custom) return custom.slice(0, MAX_DISPLAY_NAME);
  const d = toDate(date);
  const fromFile = humanizeFilename(sourceFilename);
  return fromFile ? `${fromFile} ${DASH} ${monthDay(d)}` : fallbackDisplayName(d);
}

// job_name generated before display names existed: "<sanitised file base>_<Month>_<day>_<year>".
const LEGACY_DEFAULT = new RegExp(`_(${MONTHS.join('|')})_\\d{1,2}_\\d{4}$`);

/**
 * Label for any job row, including jobs created before display names existed (display_name NULL).
 * Nothing is written: older jobs get their label computed when read. A job_name the user typed
 * is kept as is; an automatic one is replaced by the label derived from the uploaded file name.
 */
export function jobDisplayName(job) {
  const stored = cleanDisplayName(job?.display_name);
  if (stored) return stored;
  const name = cleanDisplayName(job?.job_name);
  const autoNamed = !name || LEGACY_DEFAULT.test(name);
  if (!autoNamed) return name;
  return displayNameFor({ sourceFilename: job?.source_filename, date: job?.created_at });
}
