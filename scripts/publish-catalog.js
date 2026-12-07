#!/usr/bin/env node
// Publishes the safe title catalog from finalized videos, without rewriting their playback metadata.
'use strict';
const { execFileSync } = require('child_process');
const { S3Client } = require('@aws-sdk/client-s3');
const store = require('../lambda/api/store');

const region = process.env.AWS_REGION || 'eu-west-1';
const output = (key) => execFileSync('aws', ['cloudformation', 'describe-stacks', '--region', region, '--stack-name', process.env.STACK_NAME || 'Video',
  '--query', `Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue`, '--output', 'text'], { encoding: 'utf8' }).trim();

(async () => {
  const bucket = output('VideoBucketName');
  process.env.SITE_URL = output('SiteUrl');
  const s3 = new S3Client({ region });
  const index = await store.readIndex(s3, bucket);
  await store.writeContentCatalog(s3, bucket, index);
  console.log(`content-catalog.json: ${index.videos.length} public video titles`);
})().catch((error) => { console.error(error.message); process.exit(1); });
