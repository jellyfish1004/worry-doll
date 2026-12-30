#!/usr/bin/env node
/**
 * scripts/sync-cloud.mjs — cloud/worrydoll-cloud.src.js → www/worrydoll-cloud.js
 *
 * 클라우드 모듈은 외부 번들러 없이 단일 IIFE 파일이라 그대로 복사한다.
 * Firebase 프로젝트를 만든 뒤 cloud/worrydoll-cloud.src.js 의 FIREBASE_CONFIG(apiKey · projectId · appId)를
 * 채우고 이 스크립트를 실행하면 앱 번들에 반영된다.
 *
 *   node scripts/sync-cloud.mjs            # 복사만
 *   node scripts/sync-cloud.mjs --check    # FIREBASE_CONFIG 가 비어 있으면 종료 코드 1 (CI 에서 사용)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WRAPPER = path.resolve(__dirname, '..');
const SRC = path.join(WRAPPER, 'cloud', 'worrydoll-cloud.src.js');
const OUT = path.join(WRAPPER, 'www', 'worrydoll-cloud.js');

if (!fs.existsSync(SRC)) {
  console.error(`[sync-cloud] 소스가 없습니다: ${SRC}`);
  process.exit(1);
}
const src = fs.readFileSync(SRC, 'utf8');

// FIREBASE_CONFIG 가 비어 있는지 확인 (apiKey: '' / projectId placeholder)
const apiKeyEmpty = /apiKey:\s*''/.test(src);
const projPlaceholder = /projectId:\s*'worry-doll'/.test(src);
if (apiKeyEmpty || projPlaceholder) {
  const msg = '[sync-cloud] 경고: FIREBASE_CONFIG 가 아직 비어 있습니다(릴리스 전에 Firebase 프로젝트 값으로 채우세요).';
  if (process.argv.includes('--check')) { console.error(msg); process.exit(1); }
  console.warn(msg);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.copyFileSync(SRC, OUT);
console.log(`[sync-cloud] ${path.relative(WRAPPER, SRC)} → ${path.relative(WRAPPER, OUT)} (${(fs.statSync(OUT).size / 1024).toFixed(1)} KB)`);
