const { calculate, parseCsv, csv, compile } = require('../public/js/research.js');
const data = parseCsv('Date,AAA,BBB,CCC\n2026-01-02,5,3,0\n2026-01-01,4,3,2\n2025-01-01,1,,4', []);

it('evaluates arithmetic on observed dates only and exports raw values', () => {
  const result = calculate('(AAA - BBB) * 100', data, 365);
  expect(csv(result)).toBe('Date,Result,AAA,BBB\r\n2026-01-01,100,4,3\r\n2026-01-02,200,5,3');
  expect(calculate('AAA - BBB * CCC', data).rows[0].values).toEqual([-2]);
  expect(calculate('-AAA / CCC', data, 90).rows.map((r: {values: number[]}) => r.values[0])).toEqual([-2, null]);
  expect(calculate('aaa', data, 0).rows).toHaveLength(3);
  expect(() => calculate('UNKNOWN', data)).toThrow();
  expect(() => calculate('AAA/(BBB-BBB)', data)).toThrow();
});
it.each(['', '1+2', 'AAA.a', 'window.alert(1)', 'AAA +', 'AAA BBB', 'AAA)', '(AAA', 'AAA;DROP', 'AAA'.repeat(60)])
('rejects unsafe or invalid expression %s', (expr: string) => expect(() => compile(expr)).toThrow());
it.each(['Date,US2Y\n2026-01-01,1', 'Date,A,A\n2026-01-01,1,1', 'Date,A\n2026-02-30,1',
  'Date,A\n2026-01-01,1\n2026-01-01,2', 'Date,A\n2026-01-01,=3', 'Date,FOO\n2026-01-01,'])
('rejects malformed or reserved CSV %s', (text: string) => expect(() => parseCsv(text, ['US2Y'])).toThrow());
