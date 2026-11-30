// Requires Playwright, Chromium and pdftotext. Run with: node --test tests/critical-attestation.chromium.cjs
// CHROMIUM_PATH selects a system Chromium. BC_BASELINE_ROOT enables the original-code comparison.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright');

const patched = path.join(__dirname, '..');
const origin = 'https://bacterio.test';
const cases = [
  { track: 'ide', analytics: 'IDE', count: 12, critical: [5, 0], ordinary: [1, 1] },
  { track: 'medecin', analytics: 'Médecin', count: 10, critical: [0, 0], ordinary: [0, 2] },
  { track: 'nouveau', analytics: 'Nouveaux arrivants', count: 9, critical: [6, 0], ordinary: [1, 0] },
];

async function fixture(t, root = patched) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin
      ? route.fulfill({ path: path.join(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1)) })
      : route.abort();
  });
  await page.goto(origin);
  await page.evaluate(() => {
    window.events = [];
    window.plausible = (...args) => events.push(args);
    window.printCalls = 0;
    window.print = () => { printCalls += 1; };
  });
  return page;
}

async function play(page, track, wrongByQuestion, replay = false) {
  await page.locator(replay ? '#btn-replay' : `.track-card[data-track="${track}"]`).click();
  const questions = await page.evaluate(key => QUESTIONS[key].questions, track);
  for (const [index, question] of questions.entries()) {
    const option = choice => page.locator(`.option-btn[data-original-index="${choice}"]`);
    for (const wrong of wrongByQuestion[index] ?? []) {
      assert.notEqual(wrong, question.correct);
      await option(wrong).click();
    }
    if (!(await page.locator('#btn-next').isVisible())) await option(question.correct).click();
    await page.locator('#btn-next').click();
  }
  assert.equal(await page.locator('#screen-results').isVisible(), true);
}

async function openAttestation(page, label) {
  await page.locator('#btn-attestation').click();
  assert.equal(await page.locator('.sga-badge').textContent(), 'Palier : ' + label);
}

for (const { track, analytics, count, critical, ordinary } of cases) {
  test(`${track} : erreur critique corrigée, impression, puis rejeu avec erreur ordinaire`, async t => {
    const page = await fixture(t);
    const [index, choice] = critical;
    const maximum = 15 * count;
    await play(page, track, { [index]: [choice] });
    assert.equal(await page.locator('#score-final').textContent(), String(maximum - 5));
    assert.equal(await page.locator('#score-max').textContent(), String(maximum));
    const pct = Math.round((maximum - 5) / maximum * 100);
    assert.equal(await page.locator('#score-pct').textContent(), `${pct} % des points possibles`);
    assert.equal(await page.locator('#result-level').textContent(), 'Points de sécurité à revoir');
    const option = await page.evaluate(({ track, index, choice }) =>
      QUESTIONS[track].questions[index].options[choice], { track, index, choice });
    assert.equal(await page.locator('#critical-debrief').isVisible(), true);
    assert.equal(await page.locator('#critical-list li').count(), 1);
    assert.ok((await page.locator('#critical-list li').textContent()).includes(option));
    await openAttestation(page, 'Participation');
    assert.match(await page.locator('.sga-form p').first().textContent(), /erreur critique/);

    const name = 'Camille Test';
    await page.locator('#sga-name').fill(name);
    await page.locator('#sga-fn').fill('Service fictif');
    await page.locator('.sga-ok').click();
    await page.waitForFunction(() => printCalls === 1);
    assert.ok((await page.locator('#sga-print').textContent()).includes(name));
    assert.match(await page.locator('#sga-print .sga-seuil').textContent(), /80 % des points, sans erreur critique/);
    const pdf = await page.pdf({ preferCSSPageSize: true });
    const printed = execFileSync('pdftotext', ['-', '-'], { input: pdf, encoding: 'utf8' });
    assert.ok(printed.includes(name));
    assert.match(printed, /Palier atteint : Participation/);
    assert.ok(!printed.includes(option));
    assert.doesNotMatch(printed, /Erreurs critiques à revoir|points possibles/);
    await page.waitForFunction(() => !document.querySelector('#sga-print, .sga-dlg'));
    assert.ok(!(await page.content()).includes(name));
    assert.deepEqual(await page.evaluate(() => events), [
      ['BC Jeu démarré'],
      [`BC ${analytics} démarré`],
      [`BC ${analytics} Q${String(index + 1).padStart(2, '0')} à revoir`],
      [`BC ${analytics} terminé`],
      [`BC ${analytics} niveau Expert`],
      ['BC Attestation imprimée'],
      ['Attestation · Participation'],
    ]);

    await play(page, track, { [ordinary[0]]: [ordinary[1]] }, true);
    assert.equal(await page.locator('#score-final').textContent(), String(maximum - 5));
    assert.equal(await page.locator('#critical-debrief').isVisible(), false);
    assert.equal(await page.locator('#critical-list li').count(), 0);
    await openAttestation(page, 'Réussite avec excellence');
  });
}

test('deux choix critiques sur une question restent visibles après révélation de la réponse (+5)', async t => {
  const page = await fixture(t);
  await play(page, 'ide', { 5: [2, 0] });
  assert.equal(await page.locator('#score-final').textContent(), '170');
  assert.deepEqual(await page.locator('#critical-list strong').allTextContents(), [
    'Manipulation — Nettoyage à la compresse sèche',
    'Manipulation — Rinçage direct à la seringue',
  ]);
  assert.deepEqual(await page.evaluate(() => events.filter(([event]) => event.includes('Q06'))), [
    ['BC IDE Q06 à revoir'],
  ]);
  await openAttestation(page, 'Participation');
});

test('deux erreurs ordinaires suivies d’une bonne réponse sur une question à quatre choix rapportent toujours 10 points', async t => {
  const page = await fixture(t);
  await play(page, 'ide', { 2: [0, 2] });
  assert.equal(await page.locator('#score-final').textContent(), '175');
  await openAttestation(page, 'Réussite avec excellence');
});

test('sans erreur critique, l’attestation de réussite reste accessible sous 95 %', async t => {
  const page = await fixture(t);
  await play(page, 'ide', { 1: [1, 2] });
  assert.equal(await page.locator('#score-final').textContent(), '170');
  assert.equal(await page.locator('#critical-debrief').isVisible(), false);
  await openAttestation(page, 'Réussite');
});

test('un score inférieur à 80 % donne une attestation de participation sans erreur critique', async t => {
  const page = await fixture(t);
  await play(page, 'ide', { 1: [1, 2], 3: [0, 1], 4: [0, 2], 6: [0, 2] });
  assert.equal(await page.locator('#score-final').textContent(), '140');
  assert.equal(await page.locator('#critical-debrief').isVisible(), false);
  await openAttestation(page, 'Participation');
});

test('la banque conserve 31 questions et marque seulement des choix incorrects existants', async t => {
  const page = await fixture(t);
  const questions = () => page.evaluate(() => QUESTIONS);
  const tracks = Object.values(await questions());
  assert.deepEqual(tracks.map(track => track.questions.length), [12, 10, 9]);
  for (const { questions } of tracks) {
    for (const { criticalOptions = [], correct, options } of questions) {
      assert.equal(new Set(criticalOptions).size, criticalOptions.length);
      assert.ok(criticalOptions.every(choice =>
        Number.isInteger(choice) && choice >= 0 && choice < options.length && choice !== correct));
    }
  }
  if (process.env.BC_BASELINE_ROOT) {
    const original = await fixture(t, process.env.BC_BASELINE_ROOT);
    const actual = await questions();
    Object.values(actual).forEach(track => track.questions.forEach(q => delete q.criticalOptions));
    assert.deepEqual(actual, await original.evaluate(() => QUESTIONS));
  }
});

test('contre-exemple reproduit sur le code original : 175/180 et excellence', {
  skip: !process.env.BC_BASELINE_ROOT,
}, async t => {
  const page = await fixture(t, process.env.BC_BASELINE_ROOT);
  await play(page, 'ide', { 5: [0] });
  assert.equal(await page.locator('#score-final').textContent(), '175');
  assert.equal(await page.locator('#score-max').textContent(), '180');
  await openAttestation(page, 'Réussite avec excellence');
});
