const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { getAudioPath, firstChinese } = require("../src/audio");
const { AUDIO_CACHE_DIR } = require("../src/config");

test("词条含路径分隔符时不会拼出缓存目录之外的路径", () => {
  // 自定义词库允许任意词条名，"contort / distort" 这类会被当成子目录，写入时抛 ENOENT。
  for (const word of ["contort / distort", "x/../../etc/passwd", "a..b", "don't"]) {
    assert.equal(path.dirname(getAudioPath(word)), AUDIO_CACHE_DIR, `${word} 逃出了缓存目录`);
  }
});

test("普通单词的缓存文件名带 edge- 前缀", () => {
  assert.equal(path.basename(getAudioPath("hello")), "edge-hello.mp3");
});

test("只取第一个中文释义", () => {
  assert.equal(firstChinese("取消， 撤销， 删去 (vt.)"), "取消");
  assert.equal(firstChinese("分析； 分解， 解析 (vt.)"), "分析");
  assert.equal(firstChinese("损失函数"), "损失函数");
  assert.equal(firstChinese("接受-拒绝抽样法/接受-拒绝采样法"), "接受-拒绝抽样法");
  assert.equal(firstChinese("取消 (vt.)"), "取消");
  assert.equal(firstChinese("n. 取消，撤销"), "取消");
  assert.equal(firstChinese("cancel"), "");
});
