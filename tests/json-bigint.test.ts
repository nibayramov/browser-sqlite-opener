import { Database as NativeDatabase } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { Database } from '../src/lib/sqlite/node';

function runParity(sql: string) {
  const nativeDb = new NativeDatabase(':memory:');
  const customDb = new Database(':memory:');
  try {
    const nativeRows = nativeDb.query(sql).values();
    const customRows = customDb.query(sql).values();
    expect(customRows).toEqual(nativeRows as typeof customRows);
  } finally {
    nativeDb.close();
    customDb.close();
  }
}

describe('JSON1 functions and -> / ->> operators (differential parity with bun:sqlite)', () => {
  const jsonQueries = [
    `SELECT json(' { "a" : 1 , "b" : [ 2 , 3 ] } ')`,
    `SELECT json(NULL)`,
    `SELECT json_valid('{"a":1}'), json_valid('[1,2,3]'), json_valid('{bad}'), json_valid(NULL)`,
    `SELECT json_error_position('{"a":1}'), json_error_position(NULL)`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.a')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.b')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.c')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.d')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.e')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.f')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.g')`,
    `SELECT json_type('{"a":1,"b":2.5,"c":"hi","d":true,"e":false,"f":null,"g":[1],"h":{}}', '$.h')`,
    `SELECT json_type('{"a":1}', '$.missing')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.a')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.b')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.c[1]')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.c[#-1]')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.d')`,
    `SELECT json_extract('{"a":1,"b":"hello","c":[10,20,30],"d":true,"e":null}', '$.e')`,
    `SELECT json_extract('{"a":1,"b":"hello"}', '$.a', '$.b', '$.missing')`,
    `SELECT json_array(1, 'two', 3.5, NULL)`,
    `SELECT json_object('k1', 1, 'k2', 'val', 'k3', NULL)`,
    `SELECT json_array_length('[1,2,3,4]'), json_array_length('{"a":[10,20]}', '$.a'), json_array_length('{}'), json_array_length('{"a":1}', '$.missing')`,
    `SELECT json_quote(42), json_quote('hello "world"'), json_quote(NULL)`,
    `SELECT json_set('{"a":1,"b":2}', '$.a', 99, '$.c', 3)`,
    `SELECT json_insert('{"a":1}', '$.a', 99, '$.b', 2)`,
    `SELECT json_insert('[1,2]', '$[#]', 3)`,
    `SELECT json_replace('{"a":1}', '$.a', 99, '$.b', 2)`,
    `SELECT json_remove('{"a":1,"b":2,"c":3}', '$.b')`,
    `SELECT json_remove('[10,20,30]', '$[1]')`,
    `SELECT json_patch('{"a":1,"b":{"c":2,"d":3}}', '{"b":{"c":9,"d":null},"e":5}')`,
    `SELECT '{"a":1,"b":"hi","c":[10,20]}' -> '$.b', '{"a":1,"b":"hi","c":[10,20]}' ->> '$.b'`,
    `SELECT '{"a":1,"b":"hi","c":[10,20]}' -> 'b', '{"a":1,"b":"hi","c":[10,20]}' ->> 'b'`,
    `SELECT '[10,20,30]' -> 1, '[10,20,30]' ->> 1`,
    `SELECT '{"user":{"price":25}}' -> 'user' ->> 'price' * 2`,
  ];

  for (const sql of jsonQueries) {
    test(`matches bun:sqlite for: ${sql}`, () => {
      runParity(sql);
    });
  }

  test('queries JSON columns in tables via compiled expressions and WHERE predicates', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT);
      INSERT INTO events VALUES
        (1, '{"type":"click","meta":{"score":10},"tags":["a","b"]}'),
        (2, '{"type":"purchase","meta":{"score":50},"tags":["c"]}'),
        (3, '{"type":"click","meta":{"score":30},"tags":["a","d","e"]}');
    `);

    const rows = db
      .query(`
        SELECT id, payload ->> 'type' AS kind, (payload -> 'meta' ->> 'score') + 5 AS boosted, json_array_length(payload, '$.tags') AS ntags
        FROM events
        WHERE payload ->> '$.meta.score' >= 30
        ORDER BY id ASC
      `)
      .values();

    expect(rows).toEqual([
      [2, 'purchase', 55, 1],
      [3, 'click', 35, 3],
    ]);
    db.close();
  });
});

describe('64-bit BigInt integer support', () => {
  test('handles 64-bit integer literals, parameters, arithmetic, and ORDER BY without precision loss', () => {
    const db = new Database(':memory:', { safeIntegers: true });
    db.exec(`CREATE TABLE bigs (id INTEGER PRIMARY KEY, val INTEGER)`);
    db.exec(
      `INSERT INTO bigs VALUES (1, 9223372036854775807), (2, -9223372036854775808), (3, 9007199254740993)`,
    );
    db.run(`INSERT INTO bigs VALUES (?, ?)`, 4, 9007199254740995n);

    const rows = db
      .query(
        `SELECT id, val, TYPEOF(val), QUOTE(val) FROM bigs ORDER BY val ASC`,
      )
      .values();
    expect(rows).toEqual([
      [2n, -9223372036854775808n, 'integer', '-9223372036854775808'],
      [3n, 9007199254740993n, 'integer', '9007199254740993'],
      [4n, 9007199254740995n, 'integer', '9007199254740995'],
      [1n, 9223372036854775807n, 'integer', '9223372036854775807'],
    ]);

    const arith = db
      .query(
        `SELECT 9007199254740993 + 2, 9007199254740995 - 2, ABS(-9007199254740993)`,
      )
      .values()[0];
    expect(arith).toEqual([
      9007199254740995n,
      9007199254740993n,
      9007199254740993n,
    ]);

    // Round-trip through SQLite binary format and verify with native bun:sqlite
    const bytes = db.serialize();
    const reopened = Database.deserialize(bytes, { safeIntegers: true });
    const roundTripped = reopened
      .query(`SELECT id, val FROM bigs ORDER BY id ASC`)
      .values();
    expect(roundTripped).toEqual([
      [1n, 9223372036854775807n],
      [2n, -9223372036854775808n],
      [3n, 9007199254740993n],
      [4n, 9007199254740995n],
    ]);

    const nativeDb = NativeDatabase.deserialize(bytes, { strict: false });
    expect(nativeDb.query('PRAGMA integrity_check').values()).toEqual([['ok']]);
    const nativeTexts = nativeDb
      .query('SELECT id, CAST(val AS TEXT) FROM bigs ORDER BY id ASC')
      .values();
    expect(nativeTexts).toEqual([
      [1, '9223372036854775807'],
      [2, '-9223372036854775808'],
      [3, '9007199254740993'],
      [4, '9007199254740995'],
    ]);

    nativeDb.close();
    reopened.close();
    db.close();
  });
});
