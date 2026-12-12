import { describe, it, expect } from 'vitest';
import { readPictureSettings, MAX_PICTURE_BYTES } from '../src/picture-settings.js';

const ok = {
  AWS_S3_BUCKET: ' my-bucket.pics ', AWS_REGION: ' eu-west-1 ',
  AWS_ACCESS_KEY_ID: ' AKIAABCDEFGHIJKLMNOP ', AWS_SECRET_ACCESS_KEY: ' wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY ',
};
const vals = ['my-bucket.pics', 'eu-west-1', 'AKIAABCDEFGHIJKLMNOP', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'];

describe('readPictureSettings', () => {
  it('limit is 5 MB', () => expect(MAX_PICTURE_BYTES).toBe(5242880));
  it('is on with trimmed values', () => {
    expect(readPictureSettings(ok)).toEqual({
      on: true,
      settings: { bucket: vals[0], region: vals[1], accessKeyId: vals[2], secretAccessKey: vals[3] },
      warning: null,
    });
  });
  it('is silent when none are set', () => {
    expect(readPictureSettings({ AWS_REGION: '  ' })).toEqual({ on: false, settings: null, warning: null });
  });
  it('names missing settings, never values', () => {
    const r = readPictureSettings({ ...ok, AWS_REGION: '' });
    expect(r.on).toBe(false);
    expect(r.settings).toBeNull();
    expect(r.warning).toBe('Pictures are off (missing: AWS_REGION).');
    for (const v of vals) expect(r.warning).not.toContain(v);
  });
  it.each([
    'my-bucket.pics', 'pics-xn--1', 'my-sthree-pics', 'amzn-pics', 'pics-s3', 'pics--s3',
    'pics.mrap1', 'mrap-pics', 'x-s3-pics', 'abc',
  ])('bucket %j is valid', (bucket) => {
    const r = readPictureSettings({ ...ok, AWS_S3_BUCKET: bucket });
    expect(r.on).toBe(true);
    expect(r.settings.bucket).toBe(bucket);
  });
  it.each([
    ['AWS_S3_BUCKET', 'Bad_Bucket'], ['AWS_S3_BUCKET', '192.168.1.1'], ['AWS_S3_BUCKET', '-abc'],
    ['AWS_S3_BUCKET', 'ab'], ['AWS_S3_BUCKET', 'a..b'],
    // S3-reserved prefixes and suffixes
    ['AWS_S3_BUCKET', 'xn--example'], ['AWS_S3_BUCKET', 'sthree-pics'],
    ['AWS_S3_BUCKET', 'sthree-configurator-pics'], ['AWS_S3_BUCKET', 'amzn-s3-demo-pics'],
    ['AWS_S3_BUCKET', 'example--x-s3'], ['AWS_S3_BUCKET', 'example-s3alias'],
    ['AWS_S3_BUCKET', 'example--ol-s3'], ['AWS_S3_BUCKET', 'example.mrap'],
    ['AWS_S3_BUCKET', 'example--table-s3'],
    ['AWS_REGION', 'europe'], ['AWS_REGION', 'EU-WEST-1'],
    ['AWS_ACCESS_KEY_ID', 'akiaabcdefghijklmnop'], ['AWS_ACCESS_KEY_ID', 'AKIA1'],
    ['AWS_SECRET_ACCESS_KEY', 'has space inside1234'], ['AWS_SECRET_ACCESS_KEY', 'abcdefgh\u0001ijkl'],
  ])('%s=%j is invalid', (name, bad) => {
    const r = readPictureSettings({ ...ok, [name]: bad });
    expect(r.on).toBe(false);
    expect(r.settings).toBeNull();
    expect(r.warning).toBe(`Pictures are off (invalid: ${name}).`);
    for (const v of [...vals, bad]) expect(r.warning).not.toContain(v);
  });
});
