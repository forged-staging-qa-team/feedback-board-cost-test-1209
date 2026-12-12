// Picture size limit (5 MB), shared by the server and later features.
export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

// Local shape checks only; nothing here calls AWS.
// Bucket: 3-63 chars, lowercase letters, digits, dots, hyphens; starts and ends
// with a letter or digit; no "..", not shaped like an IPv4 address; none of the
// prefixes or suffixes S3 reserves (xn--, sthree-, amzn-s3-demo-; -s3alias,
// --ol-s3, .mrap, --x-s3, --table-s3).
const RESERVED_PREFIX = /^(xn--|sthree-|amzn-s3-demo-)/;
const RESERVED_SUFFIX = /(-s3alias|--ol-s3|\.mrap|--x-s3|--table-s3)$/;
function validBucket(v) {
  return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v) && !v.includes('..') &&
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(v) && !RESERVED_PREFIX.test(v) && !RESERVED_SUFFIX.test(v);
}
// Region: like eu-west-1, us-gov-east-1.
const REGION = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
// Access key id: uppercase letters and digits, 16-128 chars.
const KEY_ID = /^[A-Z0-9]{16,128}$/;
// Secret: printable ASCII without whitespace or control characters (valid in an HTTP header).
const SECRET = /^[\x21-\x7e]{8,256}$/;

const NAMES = ['AWS_S3_BUCKET', 'AWS_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'];
const CHECKS = [validBucket, (v) => REGION.test(v), (v) => KEY_ID.test(v), (v) => SECRET.test(v)];

// Returns { on: true, settings: { bucket, region, accessKeyId, secretAccessKey }, warning: null }
// or { on: false, settings: null, warning } (warning is null when nothing is set).
export function readPictureSettings(env = process.env) {
  const vals = NAMES.map((n) => (typeof env[n] === 'string' ? env[n].trim() : ''));
  if (vals.every((v) => !v)) return { on: false, settings: null, warning: null };
  const missing = [];
  const invalid = [];
  vals.forEach((v, i) => {
    if (!v) missing.push(NAMES[i]);
    else if (!CHECKS[i](v)) invalid.push(NAMES[i]);
  });
  if (missing.length || invalid.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
    if (invalid.length) parts.push(`invalid: ${invalid.join(', ')}`);
    return { on: false, settings: null, warning: `Pictures are off (${parts.join('; ')}).` };
  }
  const [bucket, region, accessKeyId, secretAccessKey] = vals;
  return { on: true, settings: { bucket, region, accessKeyId, secretAccessKey }, warning: null };
}
