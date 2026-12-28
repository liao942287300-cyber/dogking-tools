import assert from "node:assert/strict";
import { convertDialogueText, detectDialogueLanguage, stripDialogueQuotes, unwrapDialogueText } from "../web/js/lib/h3-prompt-tools.js";

assert.equal(detectDialogueLanguage("你好"), "Chinese");
assert.equal(detectDialogueLanguage("Hello there"), "English");
assert.equal(detectDialogueLanguage("こんにちは"), "Japanese");
assert.equal(stripDialogueQuotes("“你好”"), "你好");

// 1) 选中裸台词：整段包成 <d>[Chinese] …</d>
let r = convertDialogueText("你好呀", { selection: true });
assert.equal(r.changed, true);
assert.equal(r.count, 1);
assert.equal(r.text, "<d>[Chinese] 你好呀</d>");

// 2) 选中「角色：台词」：保留前缀，只包台词
r = convertDialogueText("林夏：今天天气不错", { selection: true });
assert.equal(r.text, "林夏：<d>[Chinese] 今天天气不错</d>");

// 3) 已有 <d> 缺语言标签时自动补齐，不重复包
r = convertDialogueText("(S1) says: <d>Hello world</d>", { selection: false });
assert.equal(r.text, "(S1) says: <d>[English] Hello world</d>");
assert.equal(r.count, 1);

// 4) 整段扫描：说话标记 + 冒号
r = convertDialogueText("[Shot 1] A girl (S1) says: Hello there!\noverall_soundscape: rain", { selection: false });
assert.match(r.text, /<d>\[English\] Hello there!<\/d>/);
assert.match(r.text, /overall_soundscape: rain/);
assert.equal(r.count, 1);

// 5) 中文说话标记
r = convertDialogueText("少年笑着说：“别走。”", { selection: false });
assert.equal(r.text, "少年笑着说：<d>[Chinese] 别走。</d>");

// 6) 已有完整语言标签不动
r = convertDialogueText("A (S1) says: <d>[English] Keep this.</d>", { selection: false });
assert.equal(r.changed, false);
assert.equal(r.text, "A (S1) says: <d>[English] Keep this.</d>");

// 7) 选中多行，每行带说话标记时逐行转换
r = convertDialogueText("A (S1) says: Hi\nB (S2) says: 你好", { selection: true });
assert.equal(r.text, "A (S1) says: <d>[English] Hi</d>\nB (S2) says: <d>[Chinese] 你好</d>");
assert.equal(r.count, 2);

// 8) 未选中时，简短的「角色：台词」也转换；H3 字段名不误转
r = convertDialogueText("林夏：你好\n小明：再见\noverall_soundscape: 风声", { selection: false });
assert.equal(r.text, "林夏：<d>[Chinese] 你好</d>\n小明：<d>[Chinese] 再见</d>\noverall_soundscape: 风声");
assert.equal(r.count, 2);

// 9) 已转换的文本再次转换不会套娃
r = convertDialogueText("林夏：<d>[Chinese] 你好</d>", { selection: true });
assert.equal(r.text, "林夏：<d>[Chinese] 你好</d>");
assert.equal(r.changed, false);

// 10) 取消台词标签：去掉 <d> 与语言前缀，重复嵌套也能一次剥掉
let u = unwrapDialogueText("林夏：<d>[Chinese] 你好</d>\nA says: <d>[English] Hi</d>");
assert.equal(u.text, "林夏：你好\nA says: Hi");
assert.equal(u.count, 2);
assert.equal(u.changed, true);
u = unwrapDialogueText("小狐狸说：<d>[Chinese] 小狐狸说：<d>[Chinese] 内容</d></d>");
assert.equal(u.text, "小狐狸说：小狐狸说：内容");

console.log("h3 prompt tools tests passed");