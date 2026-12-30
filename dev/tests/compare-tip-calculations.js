#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { JSDOM } = require('jsdom');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const STORES = ['koeln', 'bonn', 'apostelnstr', 'ehrenstr'];
const POOL_START = '2026-12-01';
const POOL_END = '2026-12-29';
const AMOUNT_EPS = 1e-9;
const CENT = 0.01;

function parseArgs(argv) {
  const args = {
    fixture: process.env.FIXTURE_DIR || '',
    oldRef: '4254e73',
    outDir: path.join(__dirname, 'output')
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--fixture') args.fixture = argv[++i];
    else if (argv[i] === '--old-ref') args.oldRef = argv[++i];
    else if (argv[i] === '--out') args.outDir = argv[++i];
  }
  if (!args.fixture) {
    throw new Error('Pass --fixture /path/to/unzipped/fixture');
  }
  return args;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseMaybeJson(value) {
  if (value == null) return value;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (e) {
    return value;
  }
}

function storeKey(storeId, logical) {
  return storeId === 'koeln' ? logical : `${storeId}_${logical}`;
}

function loadFixture(fixtureDir) {
  const appState = readJson(path.join(fixtureDir, 'app_state_sanitized.json'));
  const workEntries = readJson(path.join(fixtureDir, 'work_entries_sanitized.json'));
  const stores = {};
  for (const row of appState) {
    const keys = row.state && row.state.keys ? row.state.keys : {};
    const parsed = {};
    for (const [key, value] of Object.entries(keys)) {
      parsed[key] = parseMaybeJson(value);
    }
    stores[row.store_id] = parsed;
  }
  const entriesByStore = {};
  for (const storeId of STORES) entriesByStore[storeId] = [];
  for (const row of workEntries) {
    if (row.deleted_at) continue;
    const payload = parseMaybeJson(row.payload) || {};
    entriesByStore[row.store_id].push(payload);
  }
  return { stores, entriesByStore };
}

function apostelnPoolPeriods(existing) {
  const periods = JSON.parse(JSON.stringify(existing || []));
  const open = periods.find(p => p.startDate === '2026-06-01' && (p.endDate == null || p.endDate === ''));
  if (open) open.endDate = '2026-11-30';
  const already = periods.find(p => p.startDate === POOL_START);
  if (!already) {
    const nextId = periods.length ? Math.max(...periods.map(p => Number(p.id) || 0)) + 1 : 1;
    periods.push({
      id: nextId,
      startDate: POOL_START,
      endDate: null,
      departmentSettings: {
        kitchen: {
          distributionType: 'equal-share',
          poolWith: ['kitchen', 'service', 'barista']
        },
        spueler: {
          weekdayRate: 1.5,
          weekendRate: 1.5
        }
      }
    });
  }
  return periods;
}

function prepareAppDir(label, htmlSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `trinkgeld-harness-${label}-`));
  const stub = fs.readFileSync(path.join(__dirname, 'cloud-stub.js'), 'utf8');
  let html = htmlSource.replace('<script src="cloud.js?v=38"></script>', `<script>${stub}</script>`);
  const bridge = `
    <script>
      window.__tipHarness = {
        setState: function (state) {
          workEntries = state.workEntries || [];
          tipData = state.tipData || {};
          dailyCalculations = {};
          departments = state.departments || departments;
          tipProcedurePeriods = state.tipProcedurePeriods || [];
          punctualityEnabled = !!state.punctualityEnabled;
          punctualityPeriods = state.punctualityPeriods || [];
          kitchenProcedureSettings = state.kitchenProcedureSettings || [];
          spuelerProcedureSettings = state.spuelerProcedureSettings || [];
        },
        calculateDate: function (date, tip) {
          var workDateEl = document.getElementById('workDate');
          var tipsDateEl = document.getElementById('tipsDate1');
          if (workDateEl) workDateEl.value = date;
          if (tipsDateEl) tipsDateEl.value = date;
          document.getElementById('cardTips').value = Number(tip.cardTips || 0).toFixed(2);
          document.getElementById('cashTips').value = Number(tip.cashTips || 0).toFixed(2);
          document.getElementById('totalTips').value = Number(tip.totalTips || 0).toFixed(2);
          if (typeof applySpuelerInputsFromSource === 'function') {
            applySpuelerInputsFromSource(tip, date, tip.spuelerAdjustment || tip.spuelerRate || '');
          } else {
            document.getElementById('isWeekend').value = tip.isWeekend || 'weekday';
            document.getElementById('spuelerAdjustment').value = tip.spuelerRate || tip.spuelerAdjustment || '';
          }
          var result = calculateAndSaveTips();
          return result ? JSON.parse(JSON.stringify(result)) : null;
        }
      };
    </script>
  `;
  html = html.replace('</body>', `${bridge}</body>`);
  fs.writeFileSync(path.join(dir, 'Trinkgeld.html'), html);
  return dir;
}

function seedLocalStorage(window, storeId, storeState, workEntries) {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem('current_store', storeId);
  window.sessionStorage.setItem('current_store', storeId);
  const logicalKeys = [
    'departments', 'workEntries', 'dailyCalculations', 'tipData', 'tipPaymentPeriods',
    'kitchenProcedureSettings', 'spuelerProcedureSettings', 'baristaProcedureSettings',
    'tipProcedurePeriods', 'punctuality_enabled', 'punctualityPeriods',
    'tipProcedureSettings', 'accessControlSettings', 'lockedTips'
  ];
  for (const [key, value] of Object.entries(storeState)) {
    const stored = typeof value === 'string' ? value : JSON.stringify(value);
    window.localStorage.setItem(key, stored);
  }
  // jsdom does not always honor the page's localStorage key remapping, so also
  // seed the logical keys the inline scripts read during startup.
  for (const logical of logicalKeys) {
    const value = storeState[storeKey(storeId, logical)];
    if (value === undefined) continue;
    window.localStorage.setItem(logical, typeof value === 'string' ? value : JSON.stringify(value));
  }
  const workJson = JSON.stringify(workEntries);
  window.localStorage.setItem(storeKey(storeId, 'workEntries'), workJson);
  window.localStorage.setItem('workEntries', workJson);
}

async function loadStorePage(appDir, storeId, storeState, workEntries) {
  const html = fs.readFileSync(path.join(appDir, 'Trinkgeld.html'), 'utf8');
  const dom = new JSDOM(html, {
    url: `https://trinkgeld.test/Trinkgeld.html?store=${encodeURIComponent(storeId)}`,
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    beforeParse(window) {
      seedLocalStorage(window, storeId, storeState, workEntries);
      window.alert = function () {};
      window.confirm = function () { return false; };
      window.fetch = async function () {
        throw new Error('Harness blocked network fetch');
      };
    }
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out loading ${storeId}`)), 20000);
    const done = () => {
      clearTimeout(timeout);
      resolve();
    };
    if (dom.window.document.readyState === 'complete') {
      setTimeout(done, 50);
    } else {
      dom.window.addEventListener('load', () => setTimeout(done, 50));
    }
  });
  if (!dom.window.__tipHarness) {
    throw new Error(`Harness bridge missing for ${storeId} (${appDir})`);
  }
  return dom;
}

function logicalState(storeId, storeState, workEntries, periodsOverride) {
  const get = (logical) => storeState[storeKey(storeId, logical)];
  return {
    workEntries,
    tipData: get('tipData') || {},
    departments: get('departments') || [],
    tipProcedurePeriods: periodsOverride || get('tipProcedurePeriods') || [],
    punctualityEnabled: get('punctuality_enabled') === true || get('punctuality_enabled') === 'true',
    punctualityPeriods: get('punctualityPeriods') || [],
    kitchenProcedureSettings: get('kitchenProcedureSettings') || [],
    spuelerProcedureSettings: get('spuelerProcedureSettings') || []
  };
}

async function runCalculations(appDir, storeId, storeState, workEntries, periodsOverride) {
  const stateForSeed = { ...storeState };
  if (periodsOverride) {
    stateForSeed[storeKey(storeId, 'tipProcedurePeriods')] = periodsOverride;
  }
  stateForSeed[storeKey(storeId, 'workEntries')] = workEntries;
  const dom = await loadStorePage(appDir, storeId, stateForSeed, workEntries);
  const harness = dom.window.__tipHarness;
  harness.setState(logicalState(storeId, storeState, workEntries, periodsOverride));
  const tipData = storeState[storeKey(storeId, 'tipData')] || {};
  const dates = Object.keys(tipData).sort();
  const results = {};
  for (const date of dates) {
    const tip = tipData[date] || {};
    if (!(Number(tip.totalTips) > 0)) {
      results[date] = { skipped: 'no-total' };
      continue;
    }
    try {
      const calc = harness.calculateDate(date, tip);
      results[date] = calc ? { calc } : { skipped: 'no-result' };
    } catch (e) {
      results[date] = { error: String(e && e.message ? e.message : e) };
    }
  }
  dom.window.close();
  return results;
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function personKey(dept, person) {
  return [dept, person.name || '', person.employeeNumber || '', person.hours || 0].join('|');
}

function flattenPeople(calc) {
  const rows = [];
  if (!calc) return rows;
  for (const dept of ['kitchen', 'spueler', 'service', 'barista']) {
    for (const person of calc[dept] || []) {
      rows.push({
        dept,
        name: person.name || '',
        hours: Number(person.hours) || 0,
        hourlyRate: Number(person.hourlyRate ?? person.baseRate ?? 0) || 0,
        tips: Number(person.tips) || 0
      });
    }
  }
  return rows;
}

function normalizeCalc(calc) {
  if (!calc) return null;
  const copy = JSON.parse(JSON.stringify(calc));
  delete copy.timestamp;
  return copy;
}

function nearlyEqual(a, b, eps) {
  return Math.abs((Number(a) || 0) - (Number(b) || 0)) <= eps;
}

function compareCalcOutputs(a, b) {
  const diffs = [];
  if (!a && !b) return diffs;
  if (!a || !b) {
    diffs.push(`one side missing (${a ? 'old/left present' : 'left missing'}, ${b ? 'right present' : 'right missing'})`);
    return diffs;
  }
  const left = normalizeCalc(a);
  const right = normalizeCalc(b);
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (['kitchen', 'spueler', 'service', 'barista', 'rates'].includes(key)) continue;
    const lv = left[key];
    const rv = right[key];
    if (typeof lv === 'number' || typeof rv === 'number') {
      if (!nearlyEqual(lv, rv, AMOUNT_EPS)) diffs.push(`${key}: ${lv} vs ${rv}`);
    } else if (JSON.stringify(lv) !== JSON.stringify(rv)) {
      diffs.push(`${key}: ${JSON.stringify(lv)} vs ${JSON.stringify(rv)}`);
    }
  }
  const leftRates = left.rates || {};
  const rightRates = right.rates || {};
  for (const dept of new Set([...Object.keys(leftRates), ...Object.keys(rightRates)])) {
    if (!nearlyEqual(leftRates[dept], rightRates[dept], AMOUNT_EPS)) {
      diffs.push(`rates.${dept}: ${leftRates[dept]} vs ${rightRates[dept]}`);
    }
  }
  for (const dept of ['kitchen', 'spueler', 'service', 'barista']) {
    const lp = left[dept] || [];
    const rp = right[dept] || [];
    if (lp.length !== rp.length) {
      diffs.push(`${dept} count ${lp.length} vs ${rp.length}`);
      continue;
    }
    for (let i = 0; i < lp.length; i++) {
      const fields = ['name', 'hours', 'hourlyRate', 'tips', 'status', 'baseRate'];
      for (const field of fields) {
        if (lp[i][field] === undefined && rp[i][field] === undefined) continue;
        if (typeof lp[i][field] === 'number' || typeof rp[i][field] === 'number') {
          if (!nearlyEqual(lp[i][field], rp[i][field], AMOUNT_EPS)) {
            diffs.push(`${dept}[${i}].${field}: ${lp[i][field]} vs ${rp[i][field]}`);
          }
        } else if (String(lp[i][field] ?? '') !== String(rp[i][field] ?? '')) {
          diffs.push(`${dept}[${i}].${field}: ${lp[i][field]} vs ${rp[i][field]}`);
        }
      }
    }
  }
  return diffs;
}

function compareToStored(calc, stored) {
  const diffs = [];
  if (!stored) {
    diffs.push('no stored calculation');
    return diffs;
  }
  if (!calc) {
    diffs.push('harness produced no calculation');
    return diffs;
  }
  if (!nearlyEqual(calc.totalTips, stored.totalTips, 0.001)) {
    diffs.push(`totalTips ${calc.totalTips} vs stored ${stored.totalTips}`);
  }
  const left = flattenPeople(calc);
  const right = flattenPeople(stored);
  if (left.length !== right.length) {
    diffs.push(`person count ${left.length} vs stored ${right.length}`);
  }
  const rightByName = new Map();
  for (const row of right) {
    const key = `${row.dept}|${row.name}`;
    if (!rightByName.has(key)) rightByName.set(key, []);
    rightByName.get(key).push(row);
  }
  for (const row of left) {
    const key = `${row.dept}|${row.name}`;
    const candidates = rightByName.get(key) || [];
    const match = candidates.shift();
    if (!match) {
      diffs.push(`missing stored ${key}`);
      continue;
    }
    if (!nearlyEqual(row.hours, match.hours, 1e-6) || !nearlyEqual(row.tips, match.tips, 0.011)) {
      diffs.push(`${key} hours/tips ${row.hours.toFixed(4)}/€${row.tips.toFixed(4)} vs stored ${match.hours.toFixed(4)}/€${match.tips.toFixed(4)}`);
    }
  }
  return diffs;
}

function dayTotal(calc) {
  return flattenPeople(calc).reduce((sum, row) => sum + row.tips, 0);
}

function formatEuro(value) {
  return (Number(value) || 0).toFixed(2);
}

async function main() {
  const args = parseArgs(process.argv);
  const fixture = loadFixture(args.fixture);
  fs.mkdirSync(args.outDir, { recursive: true });

  const oldHtml = execFileSync('git', ['show', `${args.oldRef}:Trinkgeld.html`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024
  });
  const newHtml = fs.readFileSync(path.join(REPO_ROOT, 'Trinkgeld.html'), 'utf8');
  const oldDir = prepareAppDir('old', oldHtml);
  const newDir = prepareAppDir('new', newHtml);

  const report = {
    oldRef: args.oldRef,
    zeroDiff: {},
    productionMatch: {},
    apostelnDecember: [],
    failures: []
  };

  const oldResults = {};
  const newResults = {};
  const newPoolResults = {};

  for (const storeId of STORES) {
    const storeState = fixture.stores[storeId];
    const workEntries = fixture.entriesByStore[storeId];
    process.stderr.write(`Running ${storeId} old/new...\n`);
    oldResults[storeId] = await runCalculations(oldDir, storeId, storeState, workEntries);
    newResults[storeId] = await runCalculations(newDir, storeId, storeState, workEntries);
    if (storeId === 'apostelnstr') {
      const poolPeriods = apostelnPoolPeriods(storeState[storeKey(storeId, 'tipProcedurePeriods')]);
      newPoolResults[storeId] = await runCalculations(newDir, storeId, storeState, workEntries, poolPeriods);
    }
  }

  for (const storeId of STORES) {
    const dates = Object.keys(oldResults[storeId]).sort();
    const bucket = {
      dates: 0,
      compared: 0,
      diffs: 0,
      skippedBoth: 0,
      examples: []
    };
    for (const date of dates) {
      if (storeId === 'apostelnstr' && date >= POOL_START) continue;
      bucket.dates += 1;
      const left = oldResults[storeId][date];
      const right = newResults[storeId][date];
      if (left.error || right.error) {
        bucket.diffs += 1;
        if (bucket.examples.length < 8) bucket.examples.push({ date, diffs: [left.error || right.error] });
        continue;
      }
      if (left.skipped && right.skipped) {
        bucket.skippedBoth += 1;
        continue;
      }
      bucket.compared += 1;
      const diffs = compareCalcOutputs(left.calc, right.calc);
      if (left.skipped || right.skipped) diffs.push(`skip mismatch ${left.skipped || ''} ${right.skipped || ''}`);
      if (diffs.length) {
        bucket.diffs += 1;
        if (bucket.examples.length < 8) bucket.examples.push({ date, diffs: diffs.slice(0, 8) });
      }
    }
    report.zeroDiff[storeId] = bucket;
    if (bucket.diffs) report.failures.push(`${storeId} old vs new diffs: ${bucket.diffs}`);
  }

  for (const storeId of STORES) {
    const stored = fixture.stores[storeId][storeKey(storeId, 'dailyCalculations')] || {};
    const bucket = {
      storedDays: Object.keys(stored).length,
      compared: 0,
      matched: 0,
      mismatched: 0,
      missingHarness: 0,
      examples: []
    };
    for (const date of Object.keys(stored).sort()) {
      const harness = oldResults[storeId][date];
      if (!harness || harness.skipped || harness.error || !harness.calc) {
        bucket.missingHarness += 1;
        if (bucket.examples.length < 8) {
          bucket.examples.push({ date, diffs: [harness && (harness.skipped || harness.error) || 'no harness result'] });
        }
        continue;
      }
      bucket.compared += 1;
      const diffs = compareToStored(harness.calc, stored[date]);
      if (diffs.length) {
        bucket.mismatched += 1;
        if (bucket.examples.length < 8) bucket.examples.push({ date, diffs: diffs.slice(0, 6) });
      } else {
        bucket.matched += 1;
      }
    }
    report.productionMatch[storeId] = bucket;
  }

  const apostelnTips = fixture.stores.apostelnstr[storeKey('apostelnstr', 'tipData')] || {};
  for (let day = 1; day <= 29; day++) {
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    const oldCalc = oldResults.apostelnstr[date] && oldResults.apostelnstr[date].calc;
    const newCalc = newPoolResults.apostelnstr[date] && newPoolResults.apostelnstr[date].calc;
    const tip = apostelnTips[date] || {};
    const row = {
      date,
      totalTips: Number(tip.totalTips) || 0,
      oldSkip: oldResults.apostelnstr[date] && (oldResults.apostelnstr[date].skipped || oldResults.apostelnstr[date].error) || null,
      newSkip: newPoolResults.apostelnstr[date] && (newPoolResults.apostelnstr[date].skipped || newPoolResults.apostelnstr[date].error) || null,
      people: [],
      oldSum: oldCalc ? dayTotal(oldCalc) : null,
      newSum: newCalc ? dayTotal(newCalc) : null
    };
    const names = new Map();
    for (const person of flattenPeople(oldCalc)) {
      names.set(`${person.dept}|${person.name}`, { dept: person.dept, name: person.name, oldTips: person.tips, newTips: null, hours: person.hours });
    }
    for (const person of flattenPeople(newCalc)) {
      const key = `${person.dept}|${person.name}`;
      const existing = names.get(key) || { dept: person.dept, name: person.name, oldTips: null, newTips: null, hours: person.hours };
      existing.newTips = person.tips;
      existing.hours = person.hours;
      names.set(key, existing);
    }
    row.people = Array.from(names.values());
    if (row.newSum != null && Math.abs(row.newSum - row.totalTips) > CENT + 1e-9) {
      report.failures.push(`${date} new total ${row.newSum} != tips ${row.totalTips}`);
    }
    report.apostelnDecember.push(row);
  }

  const unchangedPool = [];
  for (const date of Object.keys(oldResults.apostelnstr).sort()) {
    if (date < POOL_START) continue;
    const diffs = compareCalcOutputs(
      oldResults.apostelnstr[date] && oldResults.apostelnstr[date].calc,
      newResults.apostelnstr[date] && newResults.apostelnstr[date].calc
    );
    const leftSkip = oldResults.apostelnstr[date] && oldResults.apostelnstr[date].skipped;
    const rightSkip = newResults.apostelnstr[date] && newResults.apostelnstr[date].skipped;
    if ((leftSkip || rightSkip) && leftSkip === rightSkip) continue;
    if (diffs.length) unchangedPool.push({ date, diffs: diffs.slice(0, 6) });
  }
  report.apostelnDecemberWithoutPeriodChange = {
    diffs: unchangedPool.length,
    examples: unchangedPool.slice(0, 5)
  };
  if (unchangedPool.length) {
    report.failures.push(`Aposteln December changed without period data: ${unchangedPool.length}`);
  }

  const jsonPath = path.join(args.outDir, 'harness-report.json');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));

  const md = [];
  md.push('# Tip harness report');
  md.push('');
  md.push(`Old ref: \`${args.oldRef}\``);
  md.push('');
  md.push('## Zero-diff: old vs new with unchanged period data');
  md.push('');
  md.push('| Store | Dates checked | Compared | Skipped both | Diffs |');
  md.push('|---|---:|---:|---:|---:|');
  for (const storeId of STORES) {
    const b = report.zeroDiff[storeId];
    md.push(`| ${storeId} | ${b.dates} | ${b.compared} | ${b.skippedBoth} | ${b.diffs} |`);
  }
  md.push('');
  md.push('Apostelnstraße dates on/after 2026-12-01 are excluded from the table above; they are listed separately. With unchanged period data they must also stay identical.');
  md.push(`Aposteln December old vs new without the new period: ${report.apostelnDecemberWithoutPeriodChange.diffs} differing day(s).`);
  md.push('');
  md.push('## Old code vs stored dailyCalculations');
  md.push('');
  md.push('| Store | Stored days | Compared | Matched | Mismatched | Harness missing |');
  md.push('|---|---:|---:|---:|---:|---:|');
  for (const storeId of STORES) {
    const b = report.productionMatch[storeId];
    md.push(`| ${storeId} | ${b.storedDays} | ${b.compared} | ${b.matched} | ${b.mismatched} | ${b.missingHarness} |`);
  }
  md.push('');
  md.push('## Apostelnstraße 2026-12-01..29 old vs new pool');
  md.push('');
  md.push('| Date | Total tips | Old sum | New sum | New − tips | People (dept name: old → new) |');
  md.push('|---|---:|---:|---:|---:|---|');
  for (const day of report.apostelnDecember) {
    const people = day.people.map(p => `${p.dept} ${p.name}: ${p.oldTips == null ? '—' : formatEuro(p.oldTips)} → ${p.newTips == null ? '—' : formatEuro(p.newTips)}`).join('; ');
    const delta = day.newSum == null ? '—' : formatEuro(day.newSum - day.totalTips);
    md.push(`| ${day.date} | ${formatEuro(day.totalTips)} | ${day.oldSum == null ? (day.oldSkip || '—') : formatEuro(day.oldSum)} | ${day.newSum == null ? (day.newSkip || '—') : formatEuro(day.newSum)} | ${delta} | ${people || '—'} |`);
  }
  md.push('');
  if (report.failures.length) {
    md.push('## Failures');
    md.push('');
    for (const failure of report.failures) md.push(`- ${failure}`);
  } else {
    md.push('No zero-diff failures.');
  }
  const mdPath = path.join(args.outDir, 'harness-report.md');
  fs.writeFileSync(mdPath, md.join('\n'));
  process.stdout.write(md.join('\n') + '\n');
  process.stdout.write(`\nWrote ${jsonPath}\nWrote ${mdPath}\n`);
  if (report.failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
