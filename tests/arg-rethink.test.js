/* 3観点を再考させ、選んだものだけ反映。反映分は再採点で上書きされない */
const H = require('./helpers');

H.run('arg-rethink', async ({ page, base, check }) => {
  const calls = [];
  await page.route('**/api/generate', r => {
    const req = r.request().postDataJSON();
    calls.push(req);
    const json = req.mode === 'rethinkArguments'
      ? { items: [1, 2, 3].map(n => ({ argument: `the new point ${n}`, layer: null, domain: null, reason: `理由${n}` })) }
      : { evaluation: { structure: 7, content: 7, language: 7, average: 7, comments: {} }, arguments: ['scored 1', 'scored 2', 'scored 3'] };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(json) });
  });
  await page.goto(base); await page.waitForTimeout(200);
  await H.skipKeyword(page);
  await H.injectSet(page, { id: 'gen-rt', topic: 'T?', topicJa: 'テ', stance: 'agree', source: 'gemini', createdAt: 1, evaluation: null,
    bodies: [1, 2, 3].map(n => ({ argument: `old point ${n}`, sentences: ['a.', 'b.', 'c.', 'd.'], ja: '' })) });
  await page.locator('[data-action="open-set"][data-id="gen-rt"]').click(); await page.waitForTimeout(150);

  await page.locator('[data-action="open-arg-rethink"]').click();
  await page.locator('#rethinkFeedback').fill('Body 2 は教育の話');
  await page.locator('[data-action="arg-rethink-submit"]').click(); await page.waitForTimeout(250);
  check('feedback and current points sent', calls[0].feedback === 'Body 2 は教育の話' && calls[0].current[1] === 'old point 2');
  check('old and new shown', (await page.locator('.modal').innerText()).includes('old point 1') && (await page.locator('.modal').innerText()).includes('the new point 1'));

  await page.locator('.rethink-pick[data-body="2"]').uncheck();
  await page.locator('[data-action="arg-rethink-apply"]').click(); await page.waitForTimeout(150);
  const bodies = () => page.evaluate(() => JSON.parse(localStorage.getItem('et.sets'))[0].bodies);
  let b = await bodies();
  check('picked points applied', b[0].argument === 'the new point 1' && b[1].argument === 'the new point 2');
  check('unpicked point kept', b[2].argument === 'old point 3');

  await page.locator('[data-action="eval-now"]').click(); await page.waitForTimeout(300);
  b = await bodies();
  check('rescore keeps accepted points', b[0].argument === 'the new point 1' && b[1].argument === 'the new point 2');
  check('rescore updates the others', b[2].argument === 'scored 3');
});
