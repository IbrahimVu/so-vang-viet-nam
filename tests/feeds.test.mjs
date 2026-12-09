import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPublicBoard, sources } from '../feeds.mjs';

const board = (unit, buy = '13.200.000', sell = '13.600.000') => `
  <p>Đơn vị: ${unit}. Cập nhật lúc 08:30 09/12/2026</p>
  <table><tr><th>Loại vàng</th><th>Mua vào</th><th>Bán ra</th></tr>
  <tr><td>Vàng miếng SJC</td><td>${buy}</td><td>${sell}</td></tr></table>`;

test('preserves all existing brands and adds both requested brands', () => {
  assert.deepEqual(sources.map(source => source.id), [
    'sjc', 'doji', 'pnj', 'btmc', 'phu-quy', 'mi-hong', 'btmh', 'ngoc-tham', 'nhj', 'kim-ngan-phuc'
  ]);
  assert.equal(new Set(sources.map(source => source.id)).size, sources.length);
  const links = sources.flatMap(source => [source.url, ...(source.links ?? [])]);
  for (const url of [
    'https://banggia.doji.vn/gold-price', 'https://sjc.com.vn/gia-vang-online',
    'https://giavang.pnj.com.vn/', 'https://btmc.vn/Home/BGiaVang',
    'https://baotinmanhhai.vn/bang-gia-vang', 'https://www.mihong.com/gia-vang-trong-nuoc',
    'https://ngoctham.com/bang-gia-vang/', 'https://phuquy.com.vn/bang-gia/vang',
    'https://nhj.com.vn/', 'https://kimnganphuc.vn/gia-vang'
  ]) assert.ok(links.includes(url), url);
  assert.ok(links.includes('https://www.pnj.com.vn/site/gia-vang'));
  assert.ok(links.includes('https://phuquygroup.vn/'));
});

test('normalizes declared currency and weight units to VND per chỉ', () => {
  for (const [unit, buy, sell] of [
    ['đồng/chỉ', '13.200.000', '13.600.000'],
    ['đ/chỉ', '13.200.000', '13.600.000'],
    ['VNĐ/lượng', '132.000.000', '136.000.000'],
    ['1.000 VNĐ/lượng', '132.000', '136.000'],
    ['nghìn đồng/chỉ', '13.200', '13.600']
  ]) {
    const { rows } = readPublicBoard(board(unit, buy, sell), 'Bảng giá NHJ');
    assert.equal(rows[0].buy, 13_200_000);
    assert.equal(rows[0].sell, 13_600_000);
    assert.equal(rows[0].time, '2026-12-09T01:30:00.000Z');
    assert.equal(rows[0].reference, true);
  }
});

test('uses named columns rather than assuming price column order', () => {
  const html = `<p>Đồng/chỉ</p><table>
    <tr><td>Sản phẩm</td><td>Bán ra</td><td>Mua vào</td></tr>
    <tr><td>Nhẫn trơn 9999</td><td>13,600,000</td><td>13,200,000</td></tr></table>`;
  const { rows } = readPublicBoard(html, 'Bảng giá Kim Ngân Phúc');
  assert.equal(rows[0].buy, 13_200_000);
  assert.equal(rows[0].sell, 13_600_000);
  assert.equal(rows[0].kind, 'ring');
  assert.equal(rows[0].time, null);
});

test('keeps an unpublished side empty and rejects reversed prices', () => {
  assert.equal(readPublicBoard(board('đồng/chỉ', '13.200.000', '—'), 'NHJ').rows[0].sell, null);
  assert.throws(() => readPublicBoard(board('đồng/chỉ', '13.600.000', '13.200.000'), 'NHJ'));
});

test('rejects missing or conflicting units and does not read script content as prices', () => {
  assert.throws(() => readPublicBoard(board('không công bố'), 'NHJ'));
  assert.throws(() => readPublicBoard('<p>VNĐ/lượng</p>' + board('VNĐ/chỉ'), 'NHJ'));
  assert.throws(() => readPublicBoard('<script>' + board('VNĐ/chỉ') + '</script>', 'NHJ'));
});
