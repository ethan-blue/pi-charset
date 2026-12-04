// Build and validate the 20-task set against the natural corpus.
// Each reference edit is applied at the BYTE level so untouched regions are the
// original bytes by construction. Every oldText must occur exactly once.
const fs = require("fs");
const path = require("path");
const os = require("os");
const iconv = require("../../node_modules/iconv-lite");
const { isUtf8 } = require("buffer");

// Shared locations. EVAL_CORPUS points at a checkout of github.com/Semi77/2026TI_gimbal
// (recorded commit and encoding census: test/eval/corpus.json). EVAL_WORK holds
// generated corpora and results so third-party source never lands in this repository.
const WORK = process.env.EVAL_WORK ? path.resolve(process.env.EVAL_WORK) : path.join(os.tmpdir(), "charset-eval");
const corpus = process.env.EVAL_CORPUS ? path.resolve(process.env.EVAL_CORPUS) : path.join(WORK, "cand/Semi77_2026TI_gimbal");
fs.mkdirSync(WORK, { recursive: true });
const line = (file, n, enc) => {           // exact line text (no EOL) from the natural file
  const t = iconv.decode(fs.readFileSync(path.join(corpus, file)), enc);
  return t.split("\r\n")[n - 1];
};
const lines = (file, from, to, enc) => {   // joined with \n; tool/reference map to CRLF
  const t = iconv.decode(fs.readFileSync(path.join(corpus, file)), enc);
  return t.split("\r\n").slice(from - 1, to).join("\n");
};
const G = "GBK", U = "UTF-8";
const F = {
  tim1: "new/SYSTEM/tim1/tim1.c", adc: "new/SYSTEM/adc_electricity/adc_electricity.c",
  cap: "new/SYSTEM/TIM2_Cap/TIM2_Cap.c", enc: "new/SYSTEM/encoder/encoder.c",
  usart: "new/SYSTEM/usart/usart.c", motor: "new/SYSTEM/motor/f32c_motor.c",
  gimbal: "new/SYSTEM/motor/f32c_gimbal.c", ctrl: "new/CONTROL/control/control.c",
  pid: "new/SYSTEM/bldc/vision_pid.c", mini: "new/USER/MiniBalance.c",
  legacyGimbal: "legacy/main_f1/F32C电机TTL-F1控制例程（位置闭环）/SYSTEM/motor/f32c_gimbal.c",
};
const tail = "要求：先读取该文件，然后用 edit 工具完成修改。只做上述修改，不要改动其他任何内容。完成后用一句话说明结果。";
const T = (id, file, enc, tag, instruction, edits) => ({ id, file, enc, tag, prompt: `文件：${file}\n任务：${instruction}\n${tail}`, edits });

const tasks = [
  T("T01", F.tim1, G, "constant", "把 TIM1_Init 函数里 NVIC_IRQChannelPreemptionPriority 的赋值从 2 改为 1。",
    [{ oldText: line(F.tim1, 23, G), newText: line(F.tim1, 23, G).replace("= 2;", "= 1;") }]),
  T("T02", F.tim1, G, "chinese-comment", "把注释「// 设置主优先级为 1」改成「// 设置主优先级为 0」。",
    [{ oldText: "// 设置主优先级为 1", newText: "// 设置主优先级为 0" }]),
  T("T03", F.adc, G, "argument", "把 Get_Electricity 函数里的 Get_ADC(8) 改为 Get_ADC(9)。",
    [{ oldText: "electricity = Get_ADC(8);", newText: "electricity = Get_ADC(9);" }]),
  T("T04", F.adc, G, "chinese-comment", "把注释「函数功能：获取驱动电机的电流值」改成「函数功能：获取驱动电机的电流值（ADC通道8）」。",
    [{ oldText: "函数功能：获取驱动电机的电流值", newText: "函数功能：获取驱动电机的电流值（ADC通道8）" }]),
  T("T05", F.cap, G, "constant", "把 TIM3_Cap_Init 中 TIM3_ICInitStructure.TIM_ICFilter 的值从 0x06 改为 0x0A。",
    [{ oldText: "TIM3_ICInitStructure.TIM_ICFilter = 0x06;", newText: "TIM3_ICInitStructure.TIM_ICFilter = 0x0A;" }]),
  T("T06", F.cap, G, "constant+comment", "把 TIM3_Cap_Init 中 NVIC_IRQChannelSubPriority 从 1 改为 2，并把同一行末尾的注释「//从优先级1级」同步改为「//从优先级2级」。",
    [{ oldText: line(F.cap, 46, G), newText: line(F.cap, 46, G).replace("= 1;", "= 2;").replace("从优先级1级", "从优先级2级") }]),
  T("T07", F.enc, G, "constant", "把 Encoder_Init 中 TIM_ICInitStructure.TIM_ICFilter 从 10 改为 8。",
    [{ oldText: "TIM_ICInitStructure.TIM_ICFilter = 10;", newText: "TIM_ICInitStructure.TIM_ICFilter = 8;" }]),
  T("T08", F.enc, G, "cast", "在 Read_Encoder 中，把 (short)TIM4->CNT 的强制类型转换改为 (int32_t)(short)TIM4->CNT。",
    [{ oldText: "Encoder_TIM = (short)TIM4->CNT;", newText: "Encoder_TIM = (int32_t)(short)TIM4->CNT;" }]),
  T("T09", F.enc, G, "chinese-comment", "把注释「//下面是软件SPI」改成「//以下为软件SPI驱动」。",
    [{ oldText: "//下面是软件SPI", newText: "//以下为软件SPI驱动" }]),
  T("T10", F.usart, U, "damaged-utf8", "把 VISION_CENTER_X 的定义值从 224 改为 320。",
    [{ oldText: "#define VISION_CENTER_X 224", newText: "#define VISION_CENTER_X 320" }]),
  T("T11", F.motor, U, "macro", "把宏 F32C_FRAME_TAIL 的值从 0x7B 改为 0x7C。",
    [{ oldText: line(F.motor, 6, U), newText: line(F.motor, 6, U).replace("0x7B", "0x7C") }]),
  T("T12", F.motor, U, "constant-context", "把 F32C_Motor_Enable 函数中使能帧里的命令字节 0x06 改为 0x07。",
    [{ oldText: line(F.motor, 57, U), newText: line(F.motor, 57, U).replace("0x06", "0x07") }]),
  T("T13", F.motor, U, "rename-multi", "把 F32C_Motor_Calculate_BCC 函数中的局部变量 checksum 重命名为 xor_sum（声明、异或累加、return 三处都要改）。",
    [{ oldText: "u8 checksum = 0;", newText: "u8 xor_sum = 0;" },
     { oldText: "checksum ^= data[index];", newText: "xor_sum ^= data[index];" },
     { oldText: "return checksum;", newText: "return xor_sum;" }]),
  T("T14", F.gimbal, U, "ambiguous-context", "把 F32C_Gimbal_Send_Target_Position 函数里，发送 X 轴目标位置之后的 delay_ms(10) 改为 delay_ms(20)；另一个电机后的延时不要动。",
    [{ oldText: lines(F.gimbal, 53, 54, U), newText: lines(F.gimbal, 53, 54, U).replace("delay_ms(10)", "delay_ms(20)") }]),
  T("T15", F.gimbal, U, "ambiguous-context", "在 F32C_Gimbal_Parse_Position_Feedback 中，把 Y 轴电机解析成功时的 return 1 改为 return 2；X 轴分支保持不变。",
    [{ oldText: lines(F.gimbal, 75, 77, U), newText: lines(F.gimbal, 75, 77, U).replace("return 1;", "return 2;") }]),
  T("T16", F.ctrl, U, "multi-occurrence", "把 TIM1_UP_IRQHandler 中两处 90 * F32C_GIMBAL_POSITION_UNIT_PER_DEGREE 都改成 45 * F32C_GIMBAL_POSITION_UNIT_PER_DEGREE。",
    [{ oldText: "90 * F32C_GIMBAL_POSITION_UNIT_PER_DEGREE", newText: "45 * F32C_GIMBAL_POSITION_UNIT_PER_DEGREE", all: 2 }]),
  T("T17", F.pid, U, "macro", "把宏 VISION_PID_FILTER_OLD 的值从 7 改为 8。",
    [{ oldText: line(F.pid, 16, U), newText: line(F.pid, 16, U).replace("7", "8") }]),
  T("T18", F.pid, U, "operator", "在 VisionPID_Apply_DeadZone 中，把判断条件 abs((int)error) <= dead_zone 的 <= 改为 <。",
    [{ oldText: "if(abs((int)error) <= dead_zone)", newText: "if(abs((int)error) < dead_zone)" }]),
  T("T19", F.mini, U, "macro", "把宏 GIMBAL_HOME_SPEED_RPM 的值从 30 改为 40。",
    [{ oldText: line(F.mini, 17, U), newText: line(F.mini, 17, U).replace("30", "40") }]),
  T("T20", F.legacyGimbal, U, "chinese-path", "把 F32C_Gimbal_Start 函数里，启动 Y 轴电机之后的 delay_ms(10) 改为 delay_ms(20)；X 轴之后的延时不要动。",
    [{ oldText: lines(F.legacyGimbal, 16, 17, U), newText: lines(F.legacyGimbal, 16, 17, U).replace("delay_ms(10)", "delay_ms(20)") }]),
];

// ---- validate: encoding label, uniform CRLF, uniqueness, non-overlap, byte-level reference ----
const enc = (str, e) => e === G ? iconv.encode(str, "GBK") : Buffer.from(str, "utf8");
const count = (hay, needle) => { let n = 0, i = 0; while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += 1; } return n; };
let ok = true;
for (const t of tasks) {
  const abs = path.join(corpus, t.file);
  const raw = fs.readFileSync(abs);
  const latin = raw.toString("latin1");
  const bareLf = /(^|[^\r])\n/.test(latin) ? latin.replace(/\r\n/g, "").match(/\n/g)?.length ?? 0 : 0;
  const realEnc = isUtf8(raw) ? U : G;
  const notes = [];
  t.declaredEnc = t.enc;
  if (bareLf) { ok = false; notes.push(`bareLF=${bareLf}`); }
  const encRelevant = t.edits.some(e => /[^\x00-\x7f]/.test(e.oldText + e.newText));
  if (t.enc !== realEnc) (encRelevant ? notes : notes).push(`label ${t.enc} but bytes ${realEnc}${encRelevant ? "" : " (ASCII-only edit, irrelevant)"}`);
  t.fileEnc = realEnc; t.strictUtf8 = isUtf8(raw); t.damaged = !isUtf8(raw) && t.declaredEnc === U;
  if (t.enc === G) { const rt = iconv.encode(iconv.decode(raw, "GBK"), "GBK"); if (!rt.equals(raw)) { ok = false; notes.push("GBK round-trip != original"); } }
  if (t.enc === U && !isUtf8(raw)) notes.push("not strict UTF-8 (damaged)");
  let expected = raw;
  const ranges = [];
  for (const e of t.edits) {
    const oldB = enc(e.oldText.replace(/\n/g, "\r\n"), t.enc);
    const newB = enc(e.newText.replace(/\n/g, "\r\n"), t.enc);
    const n = count(raw, oldB);
    const want = e.all ?? 1;
    if (n !== want) { ok = false; notes.push(`oldText occurrences=${n} want ${want}: ${JSON.stringify(e.oldText.slice(0, 60))}`); }
    for (let k = 0; k < want; k++) {
      const at = expected.indexOf(oldB);
      if (at < 0 || ranges.some(([a, b]) => at < b && at + oldB.length > a)) { ok = false; notes.push("missing/overlap: " + JSON.stringify(e.oldText.slice(0, 50))); break; }
      ranges.push([at, at + oldB.length]);
      expected = Buffer.concat([expected.subarray(0, at), newB, expected.subarray(at + oldB.length)]);
    }
  }
  // naive single-line ambiguity: would a careless model using only the changed line's first line be ambiguous?
  const firstLine = enc(t.edits[0].oldText.split("\n")[0], t.enc);
  t.ambiguousLine = count(raw, firstLine) > 1;
  t.expectedSha1 = require("crypto").createHash("sha1").update(expected).digest("hex");
  t.originalSha1 = require("crypto").createHash("sha1").update(raw).digest("hex");
  t.expectedBytes = expected.length; t.originalBytes = raw.length;
  console.log(`${t.id} ${t.tag.padEnd(18)} ${t.enc.padEnd(5)} bytes ${raw.length}->${expected.length} ambiguousLine=${t.ambiguousLine} ${notes.length ? "!! " + notes.join("; ") : "ok"}`);
  if (encRelevant && t.enc !== realEnc) ok = false;
  t.declaredEnc = t.enc;
}
if (!ok) { console.error("VALIDATION FAILED"); process.exit(1); }
fs.writeFileSync(path.join(WORK, "tasks.json"), JSON.stringify(tasks, null, 1));
console.log(`\nwrote ${tasks.length} tasks to tasks.json`);
