// What the harness makes of a test report. The harness is one file an operator copies and it only
// runs as PID 1, so the reading is cut out of it between its two marks and run here.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./check-harness.mjs', import.meta.url), 'utf8');
const part = source.slice(source.indexOf('// -- JUnit'), source.indexOf('// -- end of JUnit'));
const { readJunit } = await import(`data:text/javascript,${encodeURIComponent(`${part}\nexport { readJunit };`)}`);

const suite = (cases, attributes = '') => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>
  <testsuite name="s" ${attributes}>\n${cases}\n  </testsuite>\n</testsuites>\n`;
const one = '<testcase name="a"/>';

describe('a JUnit report', () => {
  for (const [name, xml, passed, failed] of [
    ['real cases, nested suites, output and properties', `<testsuite><properties><property name="a>b" value='"'/></properties>
      <testsuite>${one}<testcase name="b &amp; &#10;" classname="x > y"><system-out><![CDATA[<failure/> </testsuite>]]></system-out></testcase>
      </testsuite><!-- <error/> --><system-err>a &lt; b</system-err></testsuite>`, 2, 0],
    ['a byte order mark', `\ufeff${suite(one)}`, 1, 0],
    ['none', '<testsuites/>', 0, 0],
    ['a failure', suite(`${one}<testcase name="b"><failure message="no">at x</failure></testcase>`), 1, 1],
    ['an error', suite('<testcase name="b"><error/></testcase>'), 0, 1],
    ['a rerun that passed at last', suite('<testcase name="b"><flakyFailure/></testcase>'), 0, 1],
    ['an error of a suite with no test', suite(`${one}<error message="no hook"/>`), 1, 1],
    ['a count of errors and no element', suite(one, 'errors="1"'), 1, 1],
    ['a count of failures and no element', suite(one, 'failures="2"'), 1, 1],
    ['skipped', suite(`${one}<testcase name="b"><skipped/></testcase><testcase name="c"><skipped message="x">y</skipped></testcase>`), 1, 0],
    ['GoogleTest disabled and skipped', suite(`${one}<testcase name="b" status="notrun" result="suppressed"/>
      <testcase name="c" status="run" result="skipped"/>`), 1, 0],
  ]) {
    test(name, () => {
      const found = readJunit(xml);
      assert.deepEqual([found.passed, found.failed > 0], [passed, failed > 0]);
    });
  }

  const whole = suite(one);
  for (const [name, xml] of [
    ['cut off after a case', whole.slice(0, whole.indexOf('</testsuite>'))],
    ['cut off in a tag', whole.slice(0, whole.indexOf('name="a"') + 4)],
    ['cut off in a comment', `<testsuite>${one}<!-- `],
    ['closed in the wrong order', '<testsuites><testsuite></testsuites></testsuite>'],
    ['a second root', `${whole}<testsuite>${one}</testsuite>`],
    ['text after the root', `${whole}x`],
    ['a DOCTYPE', `<!DOCTYPE testsuite><testsuite>${one}</testsuite>`],
    ['an entity declaration', `<!DOCTYPE t [<!ENTITY a "b">]><testsuite>${one}</testsuite>`],
    ['an entity declaration alone', `<testsuite><!ENTITY a "b">${one}</testsuite>`],
    ['an entity of its own', suite('<testcase name="&a;"/>')],
    ['a bare ampersand', suite('<testcase name="a">x & y</testcase>')],
    ['an attribute without quotes', suite('<testcase name=a/>')],
    ['another kind of document', '<html><testcase/></html>'],
    ['a case outside a suite', '<testsuites><testcase/></testsuites>'],
    ['a case in a case', suite('<testcase><testcase/></testcase>')],
    ['nothing', ''],
  ]) {
    test(`not a proof: ${name}`, () => assert.throws(() => readJunit(xml)));
  }

  test('a large report is read in one go', () => {
    const big = suite(`${one.repeat(100_000)}<testcase name="b"><system-out>${'x<![CDATA[y]]>'.repeat(100_000)}</system-out></testcase>`);
    assert.equal(readJunit(big).passed, 100_001);
  });
});
