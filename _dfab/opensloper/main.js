// src/engine/replies.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseReply(text, ms) {
  const parsed = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`not a JSON-RPC reply: ${text.slice(0, 80)}`);
  }
  const { result, error } = parsed;
  let rpcError;
  if (isRecord(error)) {
    rpcError = {
      code: typeof error.code === "number" ? error.code : 0,
      message: typeof error.message === "string" ? error.message : "unknown error"
    };
  }
  return { result: isRecord(result) ? result : void 0, error: rpcError, ms };
}
function numberField(result, name) {
  const value = result?.[name];
  return typeof value === "number" ? value : void 0;
}
function stringField(result, name) {
  const value = result?.[name];
  return typeof value === "string" ? value : void 0;
}
function booleanField(result, name) {
  const value = result?.[name];
  return typeof value === "boolean" ? value : void 0;
}
function stringsField(result, name) {
  const value = result?.[name];
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : void 0;
}
function numbersField(result, name) {
  const value = result?.[name];
  return Array.isArray(value) && value.every((item) => typeof item === "number") ? value : void 0;
}
function recordsField(result, name) {
  const value = result?.[name];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}
function idField(result, name) {
  const value = result?.[name];
  if (typeof value === "number") {
    return String(value);
  }
  return typeof value === "string" ? value : void 0;
}
function idsField(result, name) {
  const value = result?.[name];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    if (typeof item === "number") {
      return [String(item)];
    }
    return typeof item === "string" ? [item] : [];
  });
}

// src/engine/engine.ts
var EngineError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "EngineError";
    this.code = code;
  }
};
var Engine = class _Engine {
  worker;
  waiting = /* @__PURE__ */ new Map();
  nextId = 1;
  failure;
  constructor(worker) {
    this.worker = worker;
    worker.addEventListener("message", (event) => {
      this.receive(event.data);
    });
    worker.addEventListener("error", (event) => {
      this.stop(new Error(event.message === "" ? "The engine worker stopped" : event.message));
    });
    worker.addEventListener("messageerror", () => {
      this.stop(new Error("Could not read an engine worker message"));
    });
  }
  // Starts the worker at workerUrl and loads the module at wasmUrl into it
  static async start(workerUrl, wasmUrl) {
    const engine = new _Engine(new Worker(workerUrl, { type: "module" }));
    try {
      const loaded = await engine.send({ kind: "load", id: 0, url: wasmUrl.href });
      if (loaded.kind !== "loaded") {
        throw new Error("The engine did not load");
      }
      return { engine, loaded };
    } catch (error) {
      engine.stop(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }
  // The method's result; an EngineError when the engine refuses it
  async call(method, params = {}) {
    return (await this.callTimed(method, params)).result;
  }
  // The same, with how long the engine took, as the worker measured it, in ms
  async callTimed(method, params = {}) {
    const id = this.nextId++;
    const message = await this.send({
      kind: "call",
      id,
      request: JSON.stringify({ jsonrpc: "2.0", id, method, params })
    });
    if (message.kind !== "reply") {
      throw new Error(`no reply to ${method}`);
    }
    const reply = parseReply(message.reply, message.ms);
    if (reply.error !== void 0) {
      throw new EngineError(reply.error.code, reply.error.message);
    }
    return { result: reply.result ?? {}, ms: reply.ms };
  }
  async send(message) {
    if (this.failure !== void 0) {
      throw this.failure;
    }
    return new Promise((resolve, reject) => {
      this.waiting.set(message.id, { resolve, reject });
      try {
        this.worker.postMessage(message);
      } catch (error) {
        this.waiting.delete(message.id);
        throw error;
      }
    });
  }
  receive(message) {
    const pending = this.waiting.get(message.id);
    if (pending === void 0) return;
    this.waiting.delete(message.id);
    if (message.kind === "failed") {
      pending.reject(new Error(message.message));
    } else {
      pending.resolve(message);
    }
  }
  stop(error) {
    if (this.failure !== void 0) return;
    this.failure = error;
    this.worker.terminate();
    for (const request of this.waiting.values()) {
      request.reject(error);
    }
    this.waiting.clear();
  }
};

// src/document/patternDocument.ts
var DOCUMENT_CHANGES = [
  "pattern",
  "objectsReplaced",
  "measurements",
  "history",
  "file",
  "view"
];
function isDocumentChange(name) {
  return DOCUMENT_CHANGES.includes(name);
}
var PatternDocument = class {
  engine;
  listeners = [];
  current = {
    generation: 0,
    canUndo: false,
    canRedo: false,
    undo: "",
    redo: "",
    modified: false
  };
  // The file's name as the user chose it, for saving and the title; '' for a new pattern
  fileName = "";
  constructor(engine) {
    this.engine = engine;
  }
  get state() {
    return this.current;
  }
  addListener(listener) {
    this.listeners.push(listener);
  }
  // A panel that goes removes its listener, so the document does not keep it alive
  removeListener(listener) {
    const index = this.listeners.indexOf(listener);
    if (index >= 0) {
      this.listeners.splice(index, 1);
    }
  }
  // A method that only reads: nothing can have changed
  async read(method, params = {}) {
    return this.engine.call(method, params);
  }
  // A method that may change the pattern; the listeners hear what changed
  // whether it succeeded or was refused
  async call(method, params = {}) {
    try {
      return await this.engine.call(method, params);
    } finally {
      await this.refresh();
    }
  }
  // Asks the engine what changed and tells the listeners, when anything did
  async refresh() {
    const answer = await this.engine.call("editor_changes");
    this.current = {
      generation: numberField(answer, "generation") ?? this.current.generation,
      canUndo: booleanField(answer, "canUndo") ?? false,
      canRedo: booleanField(answer, "canRedo") ?? false,
      undo: stringField(answer, "undo") ?? "",
      redo: stringField(answer, "redo") ?? "",
      modified: booleanField(answer, "modified") ?? false
    };
    const changes = new Set((stringsField(answer, "changes") ?? []).filter(isDocumentChange));
    if (changes.size > 0) {
      for (const listener of this.listeners.slice()) {
        listener(this, changes);
      }
    }
  }
  async undo() {
    await this.ignoreRefusal(this.call("undo"));
  }
  async redo() {
    await this.ignoreRefusal(this.call("redo"));
  }
  // Nothing to undo or redo is no error to the user
  async ignoreRefusal(pending) {
    try {
      await pending;
    } catch (error) {
      if (!(error instanceof EngineError)) {
        throw error;
      }
    }
  }
};

// src/editor/rulerTicks.ts
var MEASURE_UNITS = ["mm", "cm", "in"];
var MILLIMETRES_PER_UNIT = { mm: 1, cm: 10, in: 25.4 };
var DEFAULT_GRID_STEPS = { mm: 5, cm: 0.5, in: 0.125 };
var MIN_TICK_SPACING = 6;
var MIN_LABEL_SPACING = 50;
var MIN_GRID_SPACING = 10;
var METRIC_STEPS = [1, 2, 5];
var METRIC_FIRST_POWER = -2;
var INCH_STEPS = [1 / 16, 1 / 8, 1 / 4, 1 / 2, 1, 2, 5, 10];
var TOLERANCE = 1e-9;
var RULER_MAX_STEPS = 60;
var DEFAULT_MAJOR_COUNT = 10;
var GRID_MAX_LEVELS = 20;
var MAX_DECIMALS = 4;
function stepAt(unit, index) {
  if (unit === "in") {
    const last = INCH_STEPS.length - 1;
    if (index <= last) {
      return INCH_STEPS[index] ?? 1;
    }
    const count = index - last + 2;
    return (INCH_STEPS[last - 2 + count % 3] ?? 1) * 10 ** Math.floor(count / 3);
  }
  return (METRIC_STEPS[index % METRIC_STEPS.length] ?? 1) * 10 ** (Math.floor(index / METRIC_STEPS.length) + METRIC_FIRST_POWER);
}
function isWholeMultiple(value, step) {
  return Math.abs(value / step - Math.round(value / step)) < TOLERANCE;
}
function rulerSpacing(pixelsPerUnit, unit) {
  let index = 0;
  while (index < RULER_MAX_STEPS && stepAt(unit, index) * pixelsPerUnit < MIN_TICK_SPACING) {
    index++;
  }
  const minor = stepAt(unit, index);
  while (index < RULER_MAX_STEPS && (stepAt(unit, index) * pixelsPerUnit < MIN_LABEL_SPACING || !isWholeMultiple(stepAt(unit, index), minor))) {
    index++;
  }
  return { minor, labelled: stepAt(unit, index) };
}
function gridMajorCount(step, unit) {
  if (unit !== "in" || step <= 0 || step >= 1) {
    return DEFAULT_MAJOR_COUNT;
  }
  const perInch = 1 / step;
  return isWholeMultiple(perInch, 1) ? Math.round(perInch) : DEFAULT_MAJOR_COUNT;
}
function gridSpacing(pixelsPerUnit, step, unit) {
  let minor = step;
  let count = gridMajorCount(step, unit);
  let level = 0;
  while (level < GRID_MAX_LEVELS && minor * pixelsPerUnit < MIN_GRID_SPACING) {
    if (unit === "in" && minor < 1 && isWholeMultiple(1 / minor, 2)) {
      minor *= 2;
    } else {
      minor *= count;
    }
    count = gridMajorCount(minor, unit);
    level++;
  }
  return { minor, labelled: minor * count };
}
function rulerTicks(view, vertical, length, unit) {
  const pixelsPerUnit = view.scale * MILLIMETRES_PER_UNIT[unit];
  if (pixelsPerUnit <= 0 || length <= 0) {
    return [];
  }
  const spacing = rulerSpacing(pixelsPerUnit, unit);
  const perLabel = Math.round(spacing.labelled / spacing.minor);
  const origin = vertical ? view.originY : view.originX;
  const low = -origin / pixelsPerUnit;
  const high = (length - origin) / pixelsPerUnit;
  const first = Math.ceil(low / spacing.minor - TOLERANCE);
  const last = Math.floor(high / spacing.minor + TOLERANCE);
  const ticks = [];
  for (let index = first; index <= last; index++) {
    const value = index * spacing.minor;
    let kind = "minor";
    if (index % perLabel === 0) {
      kind = "labelled";
    } else if (perLabel % 2 === 0 && index % (perLabel / 2) === 0) {
      kind = "middle";
    }
    ticks.push({ value, position: origin + value * pixelsPerUnit, kind });
  }
  return ticks;
}
function rulerLabel(value, labelled) {
  let decimals = 0;
  while (decimals < MAX_DECIMALS && !isWholeMultiple(labelled * 10 ** decimals, 1)) {
    decimals++;
  }
  let rounded = Math.round(value * 10 ** decimals) / 10 ** decimals;
  if (Math.abs(rounded) < TOLERANCE) {
    rounded = 0;
  }
  return rounded.toFixed(decimals);
}

// src/editor/scene.ts
function parseHandle(record) {
  const edge = idField(record, "edge");
  const field = stringField(record, "field");
  return edge === void 0 || field === void 0 ? void 0 : { edge, field };
}
function parseHandles(result) {
  return recordsField(result, "handles").flatMap((record) => {
    const ref = parseHandle(record);
    if (ref === void 0) {
      return [];
    }
    return [
      {
        ...ref,
        anchor: { x: numberField(record, "anchorX") ?? 0, y: numberField(record, "anchorY") ?? 0 },
        at: { x: numberField(record, "x") ?? 0, y: numberField(record, "y") ?? 0 },
        draggable: booleanField(record, "draggable") ?? false
      }
    ];
  });
}
var STATES = ["valid", "dirty", "error", "invalid", "blocked"];
function stateField(record) {
  const value = stringField(record, "state");
  return STATES.find((state) => state === value) ?? "invalid";
}
function sceneObject(record) {
  return {
    id: idField(record, "id") ?? "",
    name: stringField(record, "name") ?? "",
    state: stateField(record),
    locked: booleanField(record, "locked") ?? false,
    dimmed: booleanField(record, "dimmed") ?? false
  };
}
var EMPTY_SCENE = {
  unit: "mm",
  isolated: "",
  pieces: [],
  edges: [],
  markers: [],
  seams: [],
  notes: [],
  points: []
};
var ALIGNS = ["left", "centre", "right"];
function rectField(record, name) {
  const values = numbersField(record, name) ?? [];
  return { minX: values[0] ?? 0, minY: values[1] ?? 0, maxX: values[2] ?? 0, maxY: values[3] ?? 0 };
}
function pointField(record, name) {
  const values = numbersField(record, name) ?? [];
  return { x: values[0] ?? 0, y: values[1] ?? 0 };
}
function linesField(record, name) {
  const value = record[name];
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (line) => Array.isArray(line) && line.every((item) => typeof item === "number")
  );
}
function parseScene(result) {
  const pieces = recordsField(result, "pieces").map((record) => {
    const piece = sceneObject(record);
    return Object.assign(piece, {
      fillColor: stringField(record, "fillColor") ?? "",
      fillStyle: stringField(record, "fillStyle") ?? "",
      cutLine: numbersField(record, "cutLine") ?? [],
      marks: numbersField(record, "marks") ?? [],
      notches: numbersField(record, "notches") ?? [],
      caption: stringField(record, "caption") ?? "",
      middle: pointField(record, "middle"),
      chevrons: numbersField(record, "chevrons") ?? []
    });
  });
  const edges = recordsField(result, "edges").map((record) => {
    const normal = numbersField(record, "normal") ?? [0, 0];
    return Object.assign(sceneObject(record), {
      role: stringField(record, "role") ?? "construction",
      copyOf: idField(record, "copyOf") ?? "",
      line: numbersField(record, "line") ?? [],
      slot: numberField(record, "slot") ?? 0,
      normal: { x: normal[0] ?? 0, y: normal[1] ?? 0 }
    });
  });
  const points = recordsField(result, "points").map(
    (record) => Object.assign(sceneObject(record), {
      copyOf: idField(record, "copyOf") ?? "",
      x: numberField(record, "x") ?? 0,
      y: numberField(record, "y") ?? 0
    })
  );
  const markers = recordsField(result, "markers").map(
    (record) => Object.assign(sceneObject(record), { strokes: numbersField(record, "strokes") ?? [] })
  );
  const seams = recordsField(result, "seams").map(
    (record) => Object.assign(sceneObject(record), {
      sideA: linesField(record, "sideA"),
      sideB: linesField(record, "sideB"),
      chevronsA: numbersField(record, "chevronsA") ?? [],
      chevronsB: numbersField(record, "chevronsB") ?? []
    })
  );
  const notes = recordsField(result, "notes").map(parseNote);
  const unit = MEASURE_UNITS.find((each) => each === stringField(result, "unit")) ?? "mm";
  return { unit, isolated: idField(result, "isolated") ?? "", pieces, edges, markers, seams, notes, points };
}
function parseNote(record) {
  return Object.assign(sceneObject(record), {
    print: booleanField(record, "print") ?? true,
    lines: stringsField(record, "lines") ?? [],
    size: numberField(record, "size") ?? 0,
    lineHeight: numberField(record, "lineHeight") ?? 0,
    align: ALIGNS.find((align) => align === stringField(record, "align")) ?? "left",
    boxed: booleanField(record, "boxed") ?? false,
    font: stringField(record, "font") ?? "",
    bold: booleanField(record, "bold") ?? false,
    italic: booleanField(record, "italic") ?? false,
    box: rectField(record, "box"),
    frame: rectField(record, "frame"),
    anchor: stringField(record, "anchor") ?? "free",
    anchorAt: pointField(record, "anchorAt"),
    leader: stringField(record, "leader") ?? "none",
    leaderStrokes: numbersField(record, "leaderStrokes") ?? [],
    stamp: recordsField(record, "stamp").map((path) => ({
      d: stringField(path, "d") ?? "",
      fill: stringField(path, "fill") ?? "none",
      stroke: stringField(path, "stroke") ?? "none",
      strokeWidth: numberField(path, "strokeWidth") ?? 0,
      evenOdd: booleanField(path, "evenOdd") ?? false
    }))
  });
}
function parseTables(result) {
  return {
    tools: recordsField(result, "tools").map((record) => ({
      name: stringField(record, "name") ?? "",
      caption: stringField(record, "caption") ?? "",
      hint: stringField(record, "hint") ?? "",
      icon: stringField(record, "icon") ?? "",
      keys: stringField(record, "keys") ?? ""
    })),
    pointTypes: recordsField(result, "pointTypes").map((record) => ({
      name: stringField(record, "name") ?? "",
      caption: stringField(record, "caption") ?? "",
      hint: stringField(record, "hint") ?? ""
    })),
    roles: new Map(
      recordsField(result, "roles").map((record) => {
        const name = stringField(record, "name") ?? "";
        return [
          name,
          {
            name,
            caption: stringField(record, "caption") ?? name,
            color: stringField(record, "color") ?? "",
            dashes: numbersField(record, "dashes") ?? []
          }
        ];
      })
    ),
    shortcuts: new Map(
      recordsField(result, "shortcuts").map((record) => [
        stringField(record, "command") ?? "",
        stringField(record, "keys") ?? ""
      ])
    )
  };
}
function sceneBounds(scene) {
  let bounds;
  const add = (x, y) => {
    bounds = bounds === void 0 ? { minX: x, minY: y, maxX: x, maxY: y } : {
      minX: Math.min(bounds.minX, x),
      minY: Math.min(bounds.minY, y),
      maxX: Math.max(bounds.maxX, x),
      maxY: Math.max(bounds.maxY, y)
    };
  };
  const addLine = (line) => {
    for (let index = 0; index + 1 < line.length; index += 2) {
      add(line[index] ?? 0, line[index + 1] ?? 0);
    }
  };
  for (const piece of scene.pieces) {
    addLine(piece.cutLine);
  }
  for (const edge of scene.edges) {
    addLine(edge.line);
  }
  for (const point of scene.points) {
    add(point.x, point.y);
  }
  return bounds;
}

// src/editor/view.ts
var MIN_SCALE = 0.02;
var MAX_SCALE = 200;
var ZOOM_STEP = 1.25;
function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}
var ViewTransform = class {
  // Pixels per millimetre
  scale = 2;
  // Screen position of the model origin
  originX = 40;
  originY = 40;
  toScreen(model) {
    return { x: this.originX + model.x * this.scale, y: this.originY + model.y * this.scale };
  }
  toModel(screen) {
    return { x: (screen.x - this.originX) / this.scale, y: (screen.y - this.originY) / this.scale };
  }
  // Screen pixels as millimetres at this zoom
  pixelsToMM(pixels) {
    return pixels / this.scale;
  }
  // Zooms by factor keeping the model point under anchor (screen) still
  zoomAt(factor, anchor) {
    const fixed = this.toModel(anchor);
    this.scale = clamp(this.scale * factor, MIN_SCALE, MAX_SCALE);
    this.originX = anchor.x - fixed.x * this.scale;
    this.originY = anchor.y - fixed.y * this.scale;
  }
  pan(dx, dy) {
    this.originX += dx;
    this.originY += dy;
  }
  // Puts the model point centre in the middle of a width x height view
  centreOn(centre, width, height) {
    this.originX = width / 2 - centre.x * this.scale;
    this.originY = height / 2 - centre.y * this.scale;
  }
  // Shows bounds (model) centred in a width x height view, with margin pixels around it
  fit(bounds, width, height, margin) {
    const modelWidth = Math.max(bounds.maxX - bounds.minX, 1);
    const modelHeight = Math.max(bounds.maxY - bounds.minY, 1);
    this.scale = clamp(
      Math.min((width - 2 * margin) / modelWidth, (height - 2 * margin) / modelHeight),
      MIN_SCALE,
      MAX_SCALE
    );
    this.centreOn({ x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 }, width, height);
  }
  // Centres bounds (model) without zooming, unless all of it already shows,
  // margin pixels clear of the edges of a width x height view
  reveal(bounds, width, height, margin) {
    const corner = this.toScreen({ x: bounds.minX, y: bounds.minY });
    const otherCorner = this.toScreen({ x: bounds.maxX, y: bounds.maxY });
    if (corner.x >= margin && corner.y >= margin && otherCorner.x <= width - margin && otherCorner.y <= height - margin) {
      return;
    }
    this.pan(width / 2 - (corner.x + otherCorner.x) / 2, height / 2 - (corner.y + otherCorner.y) / 2);
  }
  // Reveals bounds when it fits at this zoom, else fits it: zooms out, never in
  show(bounds, width, height, margin) {
    if ((bounds.maxX - bounds.minX) * this.scale > width - 2 * margin || (bounds.maxY - bounds.minY) * this.scale > height - 2 * margin) {
      this.fit(bounds, width, height, margin);
    } else {
      this.reveal(bounds, width, height, margin);
    }
  }
  // Fills a width x height view with the box between two screen corners
  zoomToBox(corner, otherCorner, width, height) {
    const first = this.toModel(corner);
    const last = this.toModel(otherCorner);
    this.fit(
      {
        minX: Math.min(first.x, last.x),
        maxX: Math.max(first.x, last.x),
        minY: Math.min(first.y, last.y),
        maxY: Math.max(first.y, last.y)
      },
      width,
      height,
      0
    );
  }
};

// src/ui/latestOnly.ts
var LatestOnly = class {
  job;
  onError;
  running;
  pending;
  constructor(job, onError) {
    this.job = job;
    this.onError = onError;
  }
  push(value) {
    if (this.running !== void 0) {
      this.pending = { value };
      return;
    }
    this.running = this.drain(value);
  }
  // Drops a value waiting to run
  clear() {
    this.pending = void 0;
  }
  // Resolves once nothing runs or waits, as before ending a drag
  async idle() {
    while (this.running !== void 0) {
      await this.running;
    }
  }
  async drain(first) {
    let next = { value: first };
    while (next !== void 0) {
      try {
        await this.job(next.value);
      } catch (error) {
        this.onError(error);
      }
      next = this.pending;
      this.pending = void 0;
    }
    this.running = void 0;
  }
};

// src/ui/canvasTools.ts
var SNAP_RADIUS = 8;
var SNAP_KINDS = [
  "free",
  "point",
  "crossing",
  "edge",
  "horizontal",
  "vertical",
  "offset"
];
var CanvasToolHandler = class {
  host;
  // The engine's name for the tool
  name;
  constructor(host, name) {
    this.host = host;
    this.name = name;
  }
  // Back to the tool's first step, as when it is chosen again
  reset() {
  }
  // A left click at a screen place; shift when Shift was held
  click(_at, _shift) {
  }
  // The pointer moved over the canvas, no button held
  move(_at) {
  }
  // A press at pressAt moved far enough to be a drag: true when the tool takes
  // it, and then has dragMove and dragEnd instead of a click
  dragStart(_pressAt) {
    return false;
  }
  dragMove(_at) {
  }
  dragEnd(_at) {
  }
  // Escape or a right click: true when the tool had something to drop
  cancel() {
    return false;
  }
  // The pointer left the canvas
  leave() {
  }
  // A key besides Escape: true when the tool took it
  keyDown(_event) {
    return false;
  }
  // The pattern changed, as after undo, so what the tool holds may be gone
  sceneChanged() {
  }
  // The place a screen point is, with the snapping radius at this zoom
  place(at) {
    const model = this.host.view.toModel(at);
    return { x: model.x, y: model.y, radius: this.host.view.pixelsToMM(SNAP_RADIUS) };
  }
  // Does the tool's click in the engine, selecting and saying what it answers
  async toolClick(params) {
    const answer = await this.host.document.call("editor_tool_click", { tool: this.name, ...params });
    if (answer.select !== null) {
      this.host.select(idsField(answer, "select"));
    }
    const message = stringField(answer, "message") ?? "";
    if (message !== "") {
      this.host.showMessage(message);
    }
    return answer;
  }
  // A refusal is told to the user; anything else is a failure
  report(error) {
    if (error instanceof EngineError) {
      this.host.showMessage(error.message);
    } else {
      this.host.fail(error);
    }
  }
};
var PREVIEWS = {
  line: "line",
  curve: "line",
  circle: "circle",
  rectangle: "rectangle"
};
var SnapTool = class extends CanvasToolHandler {
  snaps;
  start;
  // Where the first click snapped, which the preview is drawn from
  startAt;
  // The curve the last click made, which Shift+click carries on
  lastCurve = "";
  lastAt;
  // Where the Point tool's drag was pressed; a drag from a point places it
  // from another (editor_rebase_point)
  dragFrom;
  dragSnaps;
  constructor(host, name) {
    super(host, name);
    this.snaps = new LatestOnly(
      async (at) => this.updateSnap(at),
      (error) => {
        this.report(error);
      }
    );
    this.dragSnaps = new LatestOnly(
      async (at) => this.updateDragSnap(at),
      (error) => {
        this.report(error);
      }
    );
  }
  dragStart(pressAt) {
    if (this.name !== "point") {
      return false;
    }
    this.snaps.clear();
    this.dragFrom = this.place(pressAt);
    return true;
  }
  dragMove(at) {
    this.lastAt = at;
    this.dragSnaps.push(at);
  }
  dragEnd(at) {
    this.finishDrag(at).catch((error) => {
      this.report(error);
    });
  }
  // A drag from a point re-points it; one from anywhere else is the click it was before
  async finishDrag(at) {
    const from = this.dragFrom;
    this.dragSnaps.clear();
    await this.dragSnaps.idle();
    this.dragFrom = void 0;
    if (from === void 0) {
      return;
    }
    const drop = await this.host.document.read("editor_rebase_snap", { from, ...this.place(at) });
    if (!isRecord(drop.from)) {
      await this.commit(at, false);
      return;
    }
    const answer = await this.host.document.call("editor_rebase_point", { from, ...this.place(at) });
    if (answer.select !== null) {
      this.host.select(idsField(answer, "select"));
    }
    this.host.showSnap(void 0);
    this.host.showToolObjects([]);
    this.host.showMessage(stringField(answer, "message") ?? "");
  }
  async updateDragSnap(at) {
    if (this.dragFrom === void 0) {
      return;
    }
    const answer = await this.host.document.read("editor_rebase_snap", { from: this.dragFrom, ...this.place(at) });
    const from = answer.from;
    if (!isRecord(from)) {
      return;
    }
    this.host.showSnap({
      kind: SNAP_KINDS.find((each) => each === stringField(answer, "kind")) ?? "free",
      at: { x: numberField(answer, "x") ?? 0, y: numberField(answer, "y") ?? 0 },
      preview: { kind: "line", from: { x: numberField(from, "x") ?? 0, y: numberField(from, "y") ?? 0 } }
    });
    this.host.showMessage(stringField(answer, "description") ?? "");
    const dragged = idField(from, "id");
    this.host.showToolObjects([...dragged === void 0 ? [] : [dragged], ...idsField(answer, "objects")]);
  }
  move(at) {
    this.lastAt = at;
    this.snaps.push(at);
  }
  leave() {
    this.snaps.clear();
    this.lastAt = void 0;
    this.host.showSnap(void 0);
    this.host.showToolObjects([]);
  }
  reset() {
    this.dropStart();
    this.leave();
  }
  cancel() {
    if (this.dragFrom !== void 0) {
      this.dragFrom = void 0;
      this.dragSnaps.clear();
      this.host.showSnap(void 0);
      this.host.showMessage("");
      return true;
    }
    if (this.start === void 0) {
      return false;
    }
    this.dropStart();
    if (this.lastAt !== void 0) {
      this.snaps.push(this.lastAt);
    }
    return true;
  }
  click(at, shift) {
    this.commit(at, shift).catch((error) => {
      this.report(error);
    });
  }
  dropStart() {
    this.start = void 0;
    this.startAt = void 0;
    this.lastCurve = "";
  }
  async commit(at, shift) {
    this.snaps.clear();
    await this.snaps.idle();
    const here = this.place(at);
    const params = { ...here, role: this.host.drawRole };
    if (this.start !== void 0) {
      params.start = this.start;
    }
    if (shift && this.name === "curve" && this.lastCurve !== "") {
      params.extend = /^\d+$/.test(this.lastCurve) ? Number(this.lastCurve) : this.lastCurve;
    }
    const answer = await this.toolClick(params);
    const made = idsField(answer, "select")[0];
    if ((this.name === "text" || this.name === "callout") && booleanField(answer, "done") === true && made !== void 0) {
      this.dropStart();
      this.host.noteAdded(made);
      return;
    }
    if (booleanField(answer, "started") === true) {
      this.start = here;
      this.startAt = void 0;
      return;
    } else if (this.name in PREVIEWS && booleanField(answer, "done") === true) {
      const end = answer.end;
      if (isRecord(end)) {
        const endAt = { x: numberField(end, "x") ?? 0, y: numberField(end, "y") ?? 0 };
        this.start = { ...endAt, radius: this.host.view.pixelsToMM(SNAP_RADIUS) };
        this.startAt = endAt;
        this.lastCurve = idField(answer, "curve") ?? "";
      } else {
        this.dropStart();
      }
    } else if (stringField(answer, "message") !== "") {
      this.dropStart();
    }
    this.snaps.push(at);
  }
  async updateSnap(at) {
    const params = { tool: this.name, ...this.place(at) };
    if (this.start !== void 0) {
      params.start = this.start;
    }
    const answer = await this.host.document.read("editor_tool_snap", params);
    const kind = SNAP_KINDS.find((each) => each === stringField(answer, "kind")) ?? "free";
    const start = answer.start;
    if (this.start !== void 0 && isRecord(start)) {
      this.startAt = { x: numberField(start, "x") ?? 0, y: numberField(start, "y") ?? 0 };
    }
    const lined = kind === "horizontal" || kind === "vertical" ? idsField(answer, "objects")[0] : void 0;
    const preview = PREVIEWS[this.name];
    this.host.showSnap({
      kind,
      at: { x: numberField(answer, "x") ?? 0, y: numberField(answer, "y") ?? 0 },
      guideFrom: lined === void 0 ? void 0 : this.host.pointAt(lined),
      preview: this.startAt !== void 0 && preview !== void 0 ? { kind: preview, from: this.startAt } : void 0
    });
    this.host.showMessage(stringField(answer, "description") ?? "");
    this.host.showToolObjects([...idsField(answer, "startObjects"), ...idsField(answer, "objects")]);
  }
};
var ClickTool = class extends CanvasToolHandler {
  click(at) {
    this.toolClick(this.place(at)).catch((error) => {
      this.report(error);
    });
  }
};
var SeamTool = class extends CanvasToolHandler {
  sideA = [];
  sideB = [];
  onB = false;
  // Each step waits for the one before, so Enter makes the seam with every
  // edge clicked before it, however fast
  steps;
  generation = 0;
  queue(step) {
    const generation = this.generation;
    const pending = (this.steps ?? Promise.resolve()).then(() => generation === this.generation ? step(generation) : void 0).catch((error) => {
      if (generation === this.generation) {
        this.report(error);
      }
    }).finally(() => {
      if (this.steps === pending) {
        this.steps = void 0;
      }
    });
    this.steps = pending;
  }
  reset() {
    this.generation++;
    this.steps = void 0;
    this.sideA = [];
    this.sideB = [];
    this.onB = false;
    this.host.showSeamSides([], []);
  }
  cancel() {
    const picking = this.steps !== void 0 || this.sideA.length > 0 || this.sideB.length > 0 || this.onB;
    if (picking) {
      this.reset();
    }
    return picking;
  }
  click(at) {
    const place = this.place(at);
    this.queue(async (generation) => this.pick(place, generation));
  }
  keyDown(event) {
    if (event.key === "Tab") {
      const onB = !event.shiftKey;
      this.queue(async (generation) => {
        this.onB = onB;
        await this.pick({}, generation);
      });
      return true;
    }
    if (event.key === "Enter") {
      this.queue(async (generation) => this.make(generation));
      return true;
    }
    return false;
  }
  // Undo may have taken away a piece or edge picked
  sceneChanged() {
    if (this.sideA.length > 0 || this.sideB.length > 0) {
      this.queue(async (generation) => this.pick({}, generation));
    }
  }
  // Without a place, only the sides as they are, and the progress
  async pick(place, generation) {
    const answer = await this.host.document.read("editor_seam_pick", {
      ...place,
      sideA: this.sideA,
      sideB: this.sideB,
      onB: this.onB
    });
    if (generation !== this.generation) {
      return;
    }
    this.sideA = recordsField(answer, "sideA");
    this.sideB = recordsField(answer, "sideB");
    const lines = isRecord(answer.lines) ? answer.lines : {};
    this.host.showSeamSides(linesField(lines, "sideA"), linesField(lines, "sideB"));
    this.host.showMessage(stringField(answer, "message") ?? "");
  }
  async make(generation) {
    const answer = await this.host.document.call("editor_seam_make", { sideA: this.sideA, sideB: this.sideB });
    if (generation !== this.generation) {
      return;
    }
    if (booleanField(answer, "done") === true) {
      this.reset();
    }
    if (answer.select !== null) {
      this.host.select(idsField(answer, "select"));
    }
    this.host.showMessage(stringField(answer, "message") ?? "");
  }
};

// src/ui/shortcuts.ts
var KEY_NAMES = {
  Comma: ",",
  Plus: "+",
  Minus: "-",
  Delete: "Delete",
  Escape: "Escape",
  Enter: "Enter",
  Tab: "Tab",
  Space: " ",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  Up: "ArrowUp",
  Down: "ArrowDown",
  F2: "F2"
};
function parseShortcut(keys) {
  const shortcut = { key: "", mod: false, ctrl: false, shift: false, alt: false };
  for (const part of keys.split("+")) {
    if (part === "Mod") {
      shortcut.mod = true;
    } else if (part === "Ctrl") {
      shortcut.ctrl = true;
    } else if (part === "Shift") {
      shortcut.shift = true;
    } else if (part === "Alt") {
      shortcut.alt = true;
    } else if (shortcut.key === "" && /^[A-Z0-9]$/.test(part)) {
      shortcut.key = part;
    } else if (shortcut.key === "" && part in KEY_NAMES) {
      shortcut.key = KEY_NAMES[part] ?? "";
    } else {
      return void 0;
    }
  }
  return shortcut.key === "" ? void 0 : shortcut;
}
function shortcutText(keys, mac = isMac()) {
  const signs = { Mod: mac ? "Cmd" : "Ctrl", Plus: "+", Minus: "-", Comma: "," };
  return keys.split("+").map((part) => signs[part] ?? part).join("+");
}
function isMac() {
  return /Mac|iPhone|iPad/.test(navigator.platform);
}
function matchesShortcut(event, shortcut) {
  const mod = isMac() ? event.metaKey : event.ctrlKey;
  const ctrl = isMac() ? event.ctrlKey : false;
  const key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
  return key === shortcut.key && mod === (shortcut.mod || !isMac() && shortcut.ctrl) && ctrl === (isMac() && shortcut.ctrl) && event.shiftKey === shortcut.shift && event.altKey === shortcut.alt;
}

// src/ui/noteEditor.ts
var MIN_FONT_PIXELS = 12;
var NoteEditor = class {
  host;
  document;
  showMessage;
  field;
  noteId = "";
  original = "";
  // Host is the element the field is placed in, over the canvas
  constructor(host, document2, showMessage2) {
    this.host = host;
    this.document = document2;
    this.showMessage = showMessage2;
  }
  get editing() {
    return this.field !== void 0;
  }
  // Opens the note's text at a screen place, with its text at fontPixels
  async open(noteId, at, fontPixels) {
    this.close();
    const answer = await this.document.read("get_object", { id: Number(noteId) });
    this.original = stringField(answer, "text") ?? "";
    this.noteId = noteId;
    const field = document.createElement("textarea");
    field.className = "note-editor";
    field.value = this.original;
    field.style.left = `${String(at.x)}px`;
    field.style.top = `${String(at.y)}px`;
    field.style.fontSize = `${String(Math.max(fontPixels, MIN_FONT_PIXELS))}px`;
    field.rows = Math.max(2, this.original.split("\n").length + 1);
    field.addEventListener("keydown", (event) => {
      this.keyDown(event);
    });
    field.addEventListener("blur", () => {
      this.commit().catch((error) => {
        this.report(error);
      });
    });
    this.field = field;
    this.host.append(field);
    field.focus();
    field.select();
  }
  // Drops the field without keeping what was typed
  close() {
    const field = this.field;
    this.field = void 0;
    field?.remove();
  }
  keyDown(event) {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
    } else if (event.key === "Enter" && (isMac() ? event.metaKey : event.ctrlKey)) {
      event.preventDefault();
      this.field?.blur();
    }
  }
  // Keeps the text when it changed; a refusal leaves the field open, saying why
  async commit() {
    const field = this.field;
    if (field === void 0) {
      return;
    }
    if (field.value === this.original) {
      this.close();
      return;
    }
    try {
      await this.document.call("set_text", { id: Number(this.noteId), text: field.value });
      this.close();
    } catch (error) {
      if (!(error instanceof EngineError)) {
        throw error;
      }
      this.showMessage(error.message);
      field.focus();
    }
  }
  report(error) {
    this.showMessage(error instanceof Error ? error.message : String(error));
  }
};

// src/editor/labelPlacement.ts
var LABEL_ALONG_FRACTIONS = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];
var CELL_LABELS = 4;
var MAX_CELLS = 128;
function rect2(minX, minY, maxX, maxY) {
  return { minX, minY, maxX, maxY };
}
function rectAround(centre, radius) {
  return rect2(centre.x - radius, centre.y - radius, centre.x + radius, centre.y + radius);
}
function overlapArea(first, second) {
  const across = Math.min(first.maxX, second.maxX) - Math.max(first.minX, second.minX);
  const down = Math.min(first.maxY, second.maxY) - Math.max(first.minY, second.minY);
  return across <= 0 || down <= 0 ? 0 : across * down;
}
function outsideArea(rect, within) {
  return (rect.maxX - rect.minX) * (rect.maxY - rect.minY) - overlapArea(rect, within);
}
function grown(extent, rect) {
  return rect2(
    Math.min(extent.minX, rect.minX),
    Math.min(extent.minY, rect.minY),
    Math.max(extent.maxX, rect.maxX),
    Math.max(extent.maxY, rect.maxY)
  );
}
function clamp2(value, low, high) {
  return Math.min(Math.max(value, low), high);
}
function placesAround(at, width, height, gap, rings) {
  const result = [];
  for (let ring = 0; ring <= rings; ring++) {
    const away = gap + ring * height;
    result.push(
      { x: at.x + away, y: at.y - away - height },
      { x: at.x + away, y: at.y + away },
      { x: at.x - away - width, y: at.y - away - height },
      { x: at.x - away - width, y: at.y + away },
      { x: at.x - width / 2, y: at.y - away - height },
      { x: at.x - width / 2, y: at.y + away },
      { x: at.x + away, y: at.y - height / 2 },
      { x: at.x - away - width, y: at.y - height / 2 }
    );
  }
  return result;
}
function placesAlong(along, width, height, gap) {
  return along.flatMap((at) => placesAround(at, width, height, gap, 0));
}
function placesStacked(topLeft, width, height, rings) {
  const result = [topLeft];
  for (let ring = 1; ring <= rings; ring++) {
    result.push({ x: topLeft.x, y: topLeft.y - ring * height }, { x: topLeft.x, y: topLeft.y + ring * height });
  }
  for (let ring = 0; ring <= rings; ring++) {
    result.push(
      { x: topLeft.x - width / 2, y: topLeft.y + ring * height },
      { x: topLeft.x + width / 2, y: topLeft.y + ring * height }
    );
  }
  return result;
}
function distance(from, to) {
  return Math.hypot(to.x - from.x, to.y - from.y);
}
function polylinePointAt(line, total, fraction) {
  let remaining = total * fraction;
  for (let index = 1; index < line.length; index++) {
    const first = line[index - 1];
    const last = line[index];
    if (first === void 0 || last === void 0) {
      break;
    }
    const step = distance(first, last);
    if (step > 0 && remaining <= step) {
      const share = remaining / step;
      return { x: first.x + (last.x - first.x) * share, y: first.y + (last.y - first.y) * share };
    }
    remaining -= step;
  }
  return line[line.length - 1] ?? { x: 0, y: 0 };
}
function polylinePlaces(line) {
  if (line.length === 0) {
    return [];
  }
  let total = 0;
  for (let index = 1; index < line.length; index++) {
    total += distance(line[index - 1] ?? { x: 0, y: 0 }, line[index] ?? { x: 0, y: 0 });
  }
  return LABEL_ALONG_FRACTIONS.map((fraction) => polylinePointAt(line, total, fraction));
}
var RectGrid = class {
  left;
  top;
  cellSize;
  columns;
  rows;
  cells;
  rects = [];
  // The query each rectangle was last counted in, so one spanning several cells counts once
  seen = [];
  query = 0;
  constructor(extent, cellSize) {
    this.left = extent.minX;
    this.top = extent.minY;
    let size = Math.max(cellSize, Math.max(extent.maxX - extent.minX, extent.maxY - extent.minY) / MAX_CELLS);
    if (size <= 0) {
      size = 1;
    }
    this.cellSize = size;
    this.columns = Math.floor((extent.maxX - this.left) / size) + 1;
    this.rows = Math.floor((extent.maxY - this.top) / size) + 1;
    this.cells = Array.from({ length: this.columns * this.rows }, () => []);
  }
  add(rect) {
    const index = this.rects.length;
    this.rects.push(rect);
    this.seen.push(-1);
    this.forCells(rect, (cell) => {
      this.cells[cell]?.push(index);
    });
  }
  overlap(rect) {
    let result = 0;
    this.query++;
    this.forCells(rect, (cell) => {
      for (const index of this.cells[cell] ?? []) {
        if (this.seen[index] !== this.query) {
          this.seen[index] = this.query;
          result += overlapArea(rect, this.rects[index] ?? rect2(0, 0, 0, 0));
        }
      }
    });
    return result;
  }
  forCells(rect, visit) {
    const lastRow = this.rows - 1;
    const lastColumn = this.columns - 1;
    const firstRow = clamp2(Math.floor((rect.minY - this.top) / this.cellSize), 0, lastRow);
    const endRow = clamp2(Math.floor((rect.maxY - this.top) / this.cellSize), 0, lastRow);
    const firstColumn = clamp2(Math.floor((rect.minX - this.left) / this.cellSize), 0, lastColumn);
    const endColumn = clamp2(Math.floor((rect.maxX - this.left) / this.cellSize), 0, lastColumn);
    for (let row = firstRow; row <= endRow; row++) {
      for (let column = firstColumn; column <= endColumn; column++) {
        visit(row * this.columns + column);
      }
    }
  }
};
function placeLabels(requests, obstacles, within) {
  if (requests.length === 0) {
    return [];
  }
  let extent;
  let totalHeight = 0;
  for (const request of requests) {
    totalHeight += request.height;
    for (const place of request.places) {
      const box = rect2(place.x, place.y, place.x + request.width, place.y + request.height);
      extent = extent === void 0 ? box : grown(extent, box);
    }
  }
  for (const box of obstacles) {
    extent = extent === void 0 ? box : grown(extent, box);
  }
  const grid = new RectGrid(extent ?? rect2(0, 0, 0, 0), CELL_LABELS * totalHeight / requests.length);
  for (const box of obstacles) {
    grid.add(box);
  }
  return requests.map((request) => {
    let result = { x: 0, y: 0 };
    let bestCost = Number.POSITIVE_INFINITY;
    let bestBox = rect2(0, 0, 0, 0);
    for (const place of request.places) {
      const box = rect2(place.x, place.y, place.x + request.width, place.y + request.height);
      let cost = grid.overlap(box);
      if (within !== void 0) {
        cost += outsideArea(box, within);
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestBox = box;
        result = place;
        if (cost <= 0) {
          break;
        }
      }
    }
    if (request.places.length > 0) {
      grid.add(bestBox);
    }
    return result;
  });
}

// src/ui/patternPainter.ts
var MARKING_LINE_WIDTH = 1.5;
var POINT_RADIUS = 3.5;
var COINCIDENT_GAP = 3;
var SNAP_MARKER_SIZE = 6;
var HANDLE_RADIUS = 4;
var HANDLE_HOVER_GROWTH = 1.5;
var DIAMOND_SCALE = 1.6;
var DASH_PIXELS_PER_MILLIMETRE = 2.5;
var CONSTRUCTION_DASH = [3, 1];
var GUIDE_DOTS = [1, 2];
var PIECE_MARK_WIDTH = 1.5;
var NOTCH_WIDTH = 2;
var PROBLEM_HALO_WIDTH = 10;
var PROBLEM_HALO_GROW = 6;
var PROBLEM_HALO = { red: 209, green: 52, blue: 56, alpha: 80 };
var SEAM_LINE_WIDTH = 4;
var LINK_ARROW_WIDTH = 2;
var LINK_ARROW_GAP = 6;
var LINK_ARROW_HEAD = 10;
var CHEVRON_SIZE = 10;
var CHEVRON_SPREAD = 150;
var CHEVRON_WIDTH = 2;
var LABEL_FONT_HEIGHT = 13;
var LABEL_LINE_HEIGHT = 1.2;
var LABEL_FONT = `${String(LABEL_FONT_HEIGHT)}px system-ui, sans-serif`;
var LABEL_GAP_PIXELS = 4;
var LABEL_RINGS = 2;
var OFFSCREEN_LABEL_PIXELS = 200;
var POINTS_TO_MM = 25.4 / 72;
var MIN_NOTE_PIXELS = 3;
var DIM_NOTE_ALPHA = 60;
var OPAQUE = 255;
var MIN_STAMP_STROKE_PIXELS = 0.5;
var NOTE_BAR_ALPHA = 40;
var LEADER_DOT_RADIUS = 0.8;
var MIN_DOT_PIXELS = 1.5;
var NOTE_TINT_ACROSS = 2;
var NOTE_TINT_DOWN = 1;
var DEFAULT_NOTE_FONT = "system-ui, sans-serif";
var FADED_ALPHA = 150;
var FULL_ALPHA = 255;
var DIM_WASH_ALPHA = 200;
var FIELD_GUIDE_WIDTH = 1;
var GHOST_RADIUS = 6;
var GHOST_WIDTH = 1.5;
function rgba(red, green, blue, alpha = FULL_ALPHA) {
  return { red, green, blue, alpha };
}
var PAPER = rgba(252, 251, 248);
var GRID_MINOR = rgba(236, 234, 228);
var GRID_MAJOR = rgba(218, 215, 207);
var INK = rgba(34, 36, 40);
var CONSTRUCTION_INK = rgba(128, 134, 145);
var SELECTED_INK = rgba(37, 116, 214);
var SNAP_INK = rgba(196, 48, 140);
var BOX_FILL = rgba(37, 116, 214, 20);
var PIECE_HOVER_TINT = rgba(37, 116, 214, 30);
var HOVER_HALO = rgba(37, 116, 214, 60);
var DEPENDENT_INK = rgba(140, 80, 200);
var ERROR_INK = rgba(209, 52, 56);
var BLOCKED_INK = rgba(226, 140, 40);
var SEAM_INK_A = rgba(214, 96, 37);
var SEAM_INK_B = rgba(20, 140, 120);
var GRADE_GHOST_INK = rgba(196, 48, 140, 160);
var GUIDE_INK = rgba(37, 116, 214, 90);
var WHITE = rgba(255, 255, 255);
function css(color) {
  return `rgba(${String(color.red)}, ${String(color.green)}, ${String(color.blue)}, ${String(color.alpha / FULL_ALPHA)})`;
}
function hexColor(hex) {
  const value = Number.parseInt(hex.replace("#", ""), 16);
  return rgba(value >> 16 & 255, value >> 8 & 255, value & 255);
}
function stateInk(state, normal) {
  if (state === "error" || state === "invalid") {
    return ERROR_INK;
  }
  return state === "blocked" ? BLOCKED_INK : normal;
}
function greyed(color) {
  const grey = Math.trunc((Math.trunc((color.red * 30 + color.green * 59 + color.blue * 11) / 100) + PAPER.red) / 2);
  return rgba(grey, grey, grey, color.alpha);
}
function inkFor(item, normal) {
  const ink = stateInk(item.state, item.locked ? greyed(normal) : normal);
  return item.state === "valid" ? ink : { ...ink, alpha: FADED_ALPHA };
}
var PatternPainter = class {
  context;
  width = 0;
  height = 0;
  // Where the notes were drawn this frame, for labels to keep off
  noteFrames = [];
  state;
  constructor(context) {
    this.context = context;
  }
  // Starts a frame of width by height CSS pixels on blank paper
  beginFrame(width, height, state) {
    this.width = width;
    this.height = height;
    this.state = state;
    this.noteFrames = [];
    this.context.fillStyle = css(PAPER);
    this.context.fillRect(0, 0, width, height);
  }
  // The grid in the pattern's unit, at the desktop's default step, its lines
  // counted in whole steps from the origin so major lines stay put, as
  // TPatternPainter.DrawGrid
  drawGrid(unit) {
    const view = this.paintState().view;
    const spacing = gridSpacing(view.scale * MILLIMETRES_PER_UNIT[unit], DEFAULT_GRID_STEPS[unit], unit);
    const step = spacing.minor * MILLIMETRES_PER_UNIT[unit];
    const perMajor = Math.max(1, Math.round(spacing.labelled / spacing.minor));
    const first = view.toModel({ x: 0, y: 0 });
    const last = view.toModel({ x: this.width, y: this.height });
    const context = this.context;
    context.lineWidth = 1;
    for (const [low, high, across] of [
      [first.x, last.x, true],
      [first.y, last.y, false]
    ]) {
      for (let index = Math.floor(low / step); index <= Math.ceil(high / step); index++) {
        const screen = view.toScreen({ x: index * step, y: index * step });
        context.strokeStyle = css(index % perMajor === 0 ? GRID_MAJOR : GRID_MINOR);
        context.beginPath();
        const line = Math.round(across ? screen.x : screen.y) + 0.5;
        if (across) {
          context.moveTo(line, 0);
          context.lineTo(line, this.height);
        } else {
          context.moveTo(0, line);
          context.lineTo(this.width, line);
        }
        context.stroke();
      }
    }
  }
  // Pieces under edges, edges under points; what an isolated piece leaves out under a wash
  drawPattern(scene, tables) {
    if (scene.isolated === "") {
      this.drawProblemHalos(scene);
      this.drawLayer(scene, tables, false);
      return;
    }
    this.drawLayer(scene, tables, true);
    this.context.fillStyle = css({ ...PAPER, alpha: DIM_WASH_ALPHA });
    this.context.fillRect(0, 0, this.width, this.height);
    this.drawProblemHalos(scene);
    this.drawLayer(scene, tables, false);
  }
  drawProblemHalos(scene) {
    const { problemIds, view } = this.paintState();
    if (problemIds.size === 0) return;
    const shown = (object) => !object.dimmed && problemIds.has(object.id);
    const context = this.context;
    context.lineWidth = PROBLEM_HALO_WIDTH;
    context.lineJoin = "round";
    context.lineCap = "round";
    context.strokeStyle = css(PROBLEM_HALO);
    context.fillStyle = css(PROBLEM_HALO);
    context.setLineDash([]);
    for (const piece of scene.pieces) {
      if (shown(piece) && piece.cutLine.length >= 6) {
        this.tracePolyline(piece.cutLine);
        context.closePath();
        context.stroke();
      }
    }
    for (const edge of scene.edges) {
      if (shown(edge) && edge.line.length >= 4) {
        const gap = edge.slot * COINCIDENT_GAP;
        this.tracePolyline(edge.line, { x: edge.normal.x * gap, y: edge.normal.y * gap });
        context.stroke();
      }
    }
    for (const seam of scene.seams) {
      if (shown(seam)) {
        this.strokeLines(seam.sideA, PROBLEM_HALO, PROBLEM_HALO_WIDTH);
        this.strokeLines(seam.sideB, PROBLEM_HALO, PROBLEM_HALO_WIDTH);
      }
    }
    for (const marker of scene.markers) {
      if (shown(marker)) this.strokeSegments(marker.strokes, css(PROBLEM_HALO), PROBLEM_HALO_WIDTH);
    }
    for (const point of scene.points) {
      if (shown(point)) {
        const at = view.toScreen(point);
        context.beginPath();
        context.arc(at.x, at.y, POINT_RADIUS + PROBLEM_HALO_GROW, 0, 2 * Math.PI);
        context.fill();
      }
    }
  }
  // Each note's text in its size and font, with a callout's leader, a white
  // box when it has one, and the tint of being hovered or selected
  drawNotes(scene) {
    for (const note of scene.notes) {
      this.drawNote(note);
    }
  }
  // The selected seams, each side in its colour with chevrons the way it
  // runs, and the sides the Seam tool is picking
  drawSeams(scene) {
    const state = this.paintState();
    for (const seam of scene.seams) {
      if (!state.selection.has(seam.id)) {
        continue;
      }
      this.strokeLines(seam.sideA, SEAM_INK_A, SEAM_LINE_WIDTH);
      this.strokeLines(seam.sideB, SEAM_INK_B, SEAM_LINE_WIDTH);
      this.drawChevrons(seam.chevronsA, SEAM_INK_A);
      this.drawChevrons(seam.chevronsB, SEAM_INK_B);
    }
    this.strokeLines(state.seamA, SEAM_INK_A, SEAM_LINE_WIDTH);
    this.strokeLines(state.seamB, SEAM_INK_B, SEAM_LINE_WIDTH);
  }
  // Over the rest, so no edge or point crosses out a label: pieces' names
  // first, then points', then edges', each where it covers least
  drawLabels(scene) {
    const state = this.paintState();
    const wanted = new Set(state.labelIds);
    if (wanted.size === 0) {
      return;
    }
    const context = this.context;
    context.font = LABEL_FONT;
    const height = Math.round(LABEL_FONT_HEIGHT * LABEL_LINE_HEIGHT);
    const requests = [];
    const texts = [];
    const request = (item, text, places2) => {
      const width = context.measureText(text).width;
      requests.push({ width, height, places: places2(width) });
      texts.push({ text, color: css(this.isSelected(item) ? SELECTED_INK : inkFor(item, INK)) });
    };
    const obstacles = [...this.noteFrames];
    for (const point of scene.points) {
      const at = state.view.toScreen(point);
      if (this.nearScreen(at)) {
        obstacles.push(rectAround(at, POINT_RADIUS));
      }
    }
    for (const piece of scene.pieces) {
      const at = state.view.toScreen(piece.middle);
      if (wanted.has(piece.id) && this.nearScreen(at)) {
        request(piece, piece.caption, (width) => placesStacked(at, width, height, LABEL_RINGS));
      }
    }
    for (const point of scene.points) {
      const at = state.view.toScreen(point);
      if (wanted.has(point.id) && this.nearScreen(at)) {
        request(point, point.name, (width) => placesAround(at, width, height, LABEL_GAP_PIXELS, LABEL_RINGS));
      }
    }
    for (const edge of scene.edges) {
      if (!wanted.has(edge.id)) {
        continue;
      }
      const line = [];
      for (let index = 0; index + 1 < edge.line.length; index += 2) {
        line.push(state.view.toScreen({ x: edge.line[index] ?? 0, y: edge.line[index + 1] ?? 0 }));
      }
      const along = polylinePlaces(line);
      if (along[0] !== void 0 && this.nearScreen(along[0])) {
        request(edge, edge.name, (width) => placesAlong(along, width, height, LABEL_GAP_PIXELS));
      }
    }
    const places = placeLabels(requests, obstacles);
    context.textBaseline = "top";
    places.forEach((place, index) => {
      const label = texts[index];
      if (label !== void 0) {
        context.fillStyle = label.color;
        context.fillText(label.text, place.x, place.y);
      }
    });
  }
  // The snap marker, a guide to the point it lines up with, and what the
  // second click would make from the first, as the desktop draws them
  drawSnap() {
    const snap = this.paintState().snap;
    if (snap === void 0) {
      return;
    }
    const view = this.paintState().view;
    const at = view.toScreen(snap.at);
    const context = this.context;
    if (snap.preview !== void 0) {
      const from = view.toScreen(snap.preview.from);
      context.strokeStyle = css(SELECTED_INK);
      context.lineWidth = 1.5;
      context.setLineDash(CONSTRUCTION_DASH.map((length) => length * context.lineWidth));
      context.beginPath();
      if (snap.preview.kind === "circle") {
        context.arc(from.x, from.y, Math.hypot(at.x - from.x, at.y - from.y), 0, 2 * Math.PI);
      } else if (snap.preview.kind === "rectangle") {
        context.rect(from.x, from.y, at.x - from.x, at.y - from.y);
      } else {
        context.moveTo(from.x, from.y);
        context.lineTo(at.x, at.y);
      }
      context.stroke();
    }
    if (snap.guideFrom !== void 0) {
      const base = view.toScreen(snap.guideFrom);
      context.strokeStyle = css(SNAP_INK);
      context.lineWidth = 1;
      context.setLineDash(GUIDE_DOTS);
      context.beginPath();
      context.moveTo(base.x, base.y);
      context.lineTo(at.x, at.y);
      context.stroke();
    }
    context.setLineDash([]);
    context.strokeStyle = css(SNAP_INK);
    context.lineWidth = 2;
    const size = SNAP_MARKER_SIZE;
    context.beginPath();
    switch (snap.kind) {
      case "point":
        context.arc(at.x, at.y, size, 0, 2 * Math.PI);
        break;
      case "crossing":
        context.moveTo(at.x - size, at.y - size);
        context.lineTo(at.x + size, at.y + size);
        context.moveTo(at.x - size, at.y + size);
        context.lineTo(at.x + size, at.y - size);
        break;
      case "edge":
        context.moveTo(at.x, at.y - size);
        context.lineTo(at.x + size, at.y);
        context.lineTo(at.x, at.y + size);
        context.lineTo(at.x - size, at.y);
        context.closePath();
        break;
      case "horizontal":
      case "vertical":
        context.rect(at.x - size + 1, at.y - size + 1, 2 * size - 2, 2 * size - 2);
        break;
      case "free":
      case "offset":
        context.lineWidth = 1.5;
        context.moveTo(at.x - size, at.y);
        context.lineTo(at.x + size, at.y);
        context.moveTo(at.x, at.y - size);
        context.lineTo(at.x, at.y + size);
        break;
    }
    context.stroke();
  }
  // Each selected curve's tangent lines. A handle set by a formula is hollow,
  // since it cannot be dragged.
  drawHandles() {
    const { handles, hoverHandle, view } = this.paintState();
    const context = this.context;
    context.setLineDash([]);
    context.lineWidth = 1;
    for (const handle of handles) {
      const anchor = view.toScreen(handle.anchor);
      const tip = view.toScreen(handle.at);
      context.strokeStyle = css(SELECTED_INK);
      context.beginPath();
      context.moveTo(anchor.x, anchor.y);
      context.lineTo(tip.x, tip.y);
      context.stroke();
      const hovered = hoverHandle?.edge === handle.edge && hoverHandle.field === handle.field;
      const radius = HANDLE_RADIUS + (hovered ? HANDLE_HOVER_GROWTH : 0);
      context.beginPath();
      context.arc(tip.x, tip.y, radius, 0, 2 * Math.PI);
      if (handle.draggable) {
        context.fillStyle = css(SELECTED_INK);
        context.fill();
      } else {
        context.fillStyle = css(PAPER);
        context.fill();
        context.lineWidth = 1.5;
        context.stroke();
        context.lineWidth = 1;
      }
    }
  }
  // Dashed across the whole canvas, or round the circle
  drawFieldGuide() {
    const guide = this.paintState().fieldGuide;
    if (guide === void 0) {
      return;
    }
    const view = this.paintState().view;
    const context = this.context;
    context.strokeStyle = css(GUIDE_INK);
    context.lineWidth = FIELD_GUIDE_WIDTH;
    context.setLineDash(CONSTRUCTION_DASH.map((length) => length * FIELD_GUIDE_WIDTH));
    context.beginPath();
    if (guide.kind === "line") {
      const start = view.toScreen(guide.from);
      const finish = view.toScreen(guide.to);
      const length = Math.hypot(finish.x - start.x, finish.y - start.y);
      if (length === 0) {
        context.setLineDash([]);
        return;
      }
      const reach = 2 * (this.width + this.height) + Math.hypot(start.x - this.width / 2, start.y - this.height / 2);
      const across = (finish.x - start.x) / length * reach;
      const down = (finish.y - start.y) / length * reach;
      context.moveTo(start.x - across, start.y - down);
      context.lineTo(start.x + across, start.y + down);
    } else {
      const centre = view.toScreen(guide.centre);
      context.arc(centre.x, centre.y, guide.radius * view.scale, 0, 2 * Math.PI);
    }
    context.stroke();
    context.setLineDash([]);
  }
  // The hovered suggestion's object at the smallest and largest sizes, and
  // the dashed ring where it would put the point
  drawSuggestPreview() {
    const preview = this.paintState().suggestPreview;
    if (preview === void 0) {
      return;
    }
    const view = this.paintState().view;
    const context = this.context;
    context.lineWidth = GHOST_WIDTH;
    context.setLineDash(CONSTRUCTION_DASH.map((length) => length * GHOST_WIDTH));
    context.strokeStyle = css(GRADE_GHOST_INK);
    for (const ghost of preview.ghosts) {
      context.beginPath();
      for (const line of ghost.lines) {
        for (let index = 0; index + 1 < line.length; index += 2) {
          const at = view.toScreen({ x: line[index] ?? 0, y: line[index + 1] ?? 0 });
          if (index === 0) {
            context.moveTo(at.x, at.y);
          } else {
            context.lineTo(at.x, at.y);
          }
        }
      }
      if (ghost.point !== void 0) {
        const spot = view.toScreen(ghost.point);
        context.moveTo(spot.x + GHOST_RADIUS, spot.y);
        context.arc(spot.x, spot.y, GHOST_RADIUS, 0, 2 * Math.PI);
      }
      context.stroke();
    }
    if (preview.position !== void 0) {
      const at = view.toScreen(preview.position);
      context.strokeStyle = css(SELECTED_INK);
      context.beginPath();
      context.arc(at.x, at.y, GHOST_RADIUS, 0, 2 * Math.PI);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = css(HOVER_HALO);
      context.beginPath();
      context.arc(at.x, at.y, POINT_RADIUS, 0, 2 * Math.PI);
      context.fill();
    }
    context.setLineDash([]);
  }
  drawBox() {
    const box = this.paintState().box;
    if (box === void 0) {
      return;
    }
    const [corner, otherCorner] = box;
    const context = this.context;
    context.fillStyle = css(BOX_FILL);
    context.strokeStyle = css(SELECTED_INK);
    context.lineWidth = 1;
    context.setLineDash([]);
    const left = Math.min(corner.x, otherCorner.x);
    const top = Math.min(corner.y, otherCorner.y);
    const boxWidth = Math.abs(corner.x - otherCorner.x);
    const boxHeight = Math.abs(corner.y - otherCorner.y);
    context.fillRect(left, top, boxWidth, boxHeight);
    context.strokeRect(left + 0.5, top + 0.5, boxWidth, boxHeight);
  }
  paintState() {
    if (this.state === void 0) {
      throw new Error("drawing outside a frame");
    }
    return this.state;
  }
  isSelected(item, copyOf = "") {
    const selection = this.paintState().selection;
    return selection.has(item.id) || copyOf !== "" && selection.has(copyOf);
  }
  tracePolyline(line, shift = { x: 0, y: 0 }) {
    const view = this.paintState().view;
    this.context.beginPath();
    for (let index = 0; index + 1 < line.length; index += 2) {
      const at = view.toScreen({ x: line[index] ?? 0, y: line[index + 1] ?? 0 });
      if (index === 0) {
        this.context.moveTo(at.x + shift.x, at.y + shift.y);
      } else {
        this.context.lineTo(at.x + shift.x, at.y + shift.y);
      }
    }
  }
  drawNote(note) {
    const state = this.paintState();
    const view = state.view;
    const context = this.context;
    const selected = this.isSelected(note);
    const topLeft = view.toScreen({ x: note.box.minX, y: note.box.minY });
    const bottomRight = view.toScreen({ x: note.box.maxX, y: note.box.maxY });
    const frameFirst = view.toScreen({ x: note.frame.minX, y: note.frame.minY });
    const frameLast = view.toScreen({ x: note.frame.maxX, y: note.frame.maxY });
    if (this.nearScreen(frameFirst) || this.nearScreen(frameLast)) {
      this.noteFrames.push({ minX: frameFirst.x, minY: frameFirst.y, maxX: frameLast.x, maxY: frameLast.y });
    }
    let ink = selected ? SELECTED_INK : inkFor(note, INK);
    if (!note.print) {
      ink = { ...ink, alpha: Math.trunc(ink.alpha / 2) };
    }
    if (note.dimmed) {
      ink = { ...ink, alpha: DIM_NOTE_ALPHA };
    }
    const dragged = state.draggedTip?.id === note.id ? state.draggedTip : void 0;
    const tip = dragged?.at ?? note.anchorAt;
    const leaderStrokes = dragged?.leaderStrokes ?? note.leaderStrokes;
    if (note.leader !== "none" && leaderStrokes.length >= 4) {
      this.strokeSegments(leaderStrokes, css(ink), 1);
      if (note.leader === "dot") {
        const spot = view.toScreen(tip);
        context.fillStyle = css(ink);
        context.beginPath();
        context.arc(spot.x, spot.y, Math.max(MIN_DOT_PIXELS, LEADER_DOT_RADIUS * view.scale), 0, 2 * Math.PI);
        context.fill();
      }
    } else if (selected && note.anchor !== "free") {
      const anchor = view.toScreen(note.anchorAt);
      context.strokeStyle = css(HOVER_HALO);
      context.lineWidth = 1;
      context.setLineDash(GUIDE_DOTS);
      context.beginPath();
      context.moveTo(anchor.x, anchor.y);
      context.lineTo(topLeft.x, topLeft.y);
      context.stroke();
      context.setLineDash([]);
    }
    if (selected && note.leader !== "none" && state.tipHandles) {
      const spot = view.toScreen(tip);
      context.beginPath();
      context.arc(spot.x, spot.y, HANDLE_RADIUS, 0, 2 * Math.PI);
      context.fillStyle = css(PAPER);
      context.fill();
      context.strokeStyle = css(SELECTED_INK);
      context.lineWidth = 1.5;
      context.stroke();
    }
    if (!note.dimmed && state.problemIds.has(note.id)) {
      context.fillStyle = css(PROBLEM_HALO);
      context.fillRect(
        frameFirst.x - PROBLEM_HALO_GROW,
        frameFirst.y - PROBLEM_HALO_GROW,
        frameLast.x - frameFirst.x + 2 * PROBLEM_HALO_GROW,
        frameLast.y - frameFirst.y + 2 * PROBLEM_HALO_GROW
      );
    }
    if (note.boxed) {
      context.fillStyle = css(WHITE);
      context.fillRect(frameFirst.x, frameFirst.y, frameLast.x - frameFirst.x, frameLast.y - frameFirst.y);
    }
    if (selected || note.id === state.hoverId) {
      context.fillStyle = css(PIECE_HOVER_TINT);
      context.fillRect(
        topLeft.x - NOTE_TINT_ACROSS,
        topLeft.y - NOTE_TINT_DOWN,
        bottomRight.x - topLeft.x + 2 * NOTE_TINT_ACROSS,
        bottomRight.y - topLeft.y + 2 * NOTE_TINT_DOWN
      );
    }
    if (note.stamp.length > 0) {
      let alpha = 1;
      if (!note.print) {
        alpha = 1 / 2;
      }
      if (note.dimmed) {
        alpha = DIM_NOTE_ALPHA / OPAQUE;
      }
      this.drawStamp(note, alpha);
      return;
    }
    const emPixels = note.size * POINTS_TO_MM * view.scale;
    if (emPixels < MIN_NOTE_PIXELS) {
      context.fillStyle = css({ ...ink, alpha: NOTE_BAR_ALPHA });
      context.fillRect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
      return;
    }
    const family = note.font === "" ? DEFAULT_NOTE_FONT : `"${note.font}", ${DEFAULT_NOTE_FONT}`;
    context.font = `${note.italic ? "italic " : ""}${note.bold ? "bold " : ""}${String(emPixels)}px ${family}`;
    context.fillStyle = css(ink);
    context.textBaseline = "top";
    const boxPixels = bottomRight.x - topLeft.x;
    note.lines.forEach((line, index) => {
      const width = context.measureText(line).width;
      let left = topLeft.x;
      if (note.align === "centre") {
        left += (boxPixels - width) / 2;
      } else if (note.align === "right") {
        left += boxPixels - width;
      }
      context.fillText(line, left, topLeft.y + index * note.lineHeight * view.scale);
    });
  }
  // Its paths in model mm, so the canvas scales them, strokes too, as the view does
  drawStamp(note, alpha) {
    const view = this.paintState().view;
    const context = this.context;
    context.save();
    context.globalAlpha = alpha;
    context.transform(view.scale, 0, 0, view.scale, view.originX, view.originY);
    for (const path of note.stamp) {
      const shape = new Path2D(path.d);
      if (path.fill !== "none") {
        context.fillStyle = path.fill;
        context.fill(shape, path.evenOdd ? "evenodd" : "nonzero");
      }
      if (path.stroke !== "none") {
        context.strokeStyle = path.stroke;
        context.lineWidth = Math.max(path.strokeWidth, MIN_STAMP_STROKE_PIXELS / view.scale);
        context.stroke(shape);
      }
    }
    context.restore();
  }
  // Near enough the canvas for its label to matter
  nearScreen(at) {
    return at.x > -OFFSCREEN_LABEL_PIXELS && at.y > -OFFSCREEN_LABEL_PIXELS && at.x < this.width + OFFSCREEN_LABEL_PIXELS && at.y < this.height + OFFSCREEN_LABEL_PIXELS;
  }
  strokeLines(lines, color, width) {
    const context = this.context;
    context.strokeStyle = css(color);
    context.lineWidth = width;
    context.setLineDash([]);
    for (const line of lines) {
      this.tracePolyline(line);
      context.stroke();
    }
  }
  // Chevrons as a flat list, x, y and the angle each points (degrees,
  // anticlockwise on screen), drawn at the same size at any zoom
  drawChevrons(chevrons, color) {
    const view = this.paintState().view;
    const context = this.context;
    context.strokeStyle = css(color);
    context.lineWidth = CHEVRON_WIDTH;
    context.setLineDash([]);
    for (let index = 0; index + 2 < chevrons.length; index += 3) {
      const tip = view.toScreen({ x: chevrons[index] ?? 0, y: chevrons[index + 1] ?? 0 });
      const angle = chevrons[index + 2] ?? 0;
      const wing = (turn) => {
        const radians = (angle + turn) * Math.PI / 180;
        return { x: tip.x + CHEVRON_SIZE * Math.cos(radians), y: tip.y - CHEVRON_SIZE * Math.sin(radians) };
      };
      const first = wing(CHEVRON_SPREAD);
      const last = wing(-CHEVRON_SPREAD);
      context.beginPath();
      context.moveTo(first.x, first.y);
      context.lineTo(tip.x, tip.y);
      context.lineTo(last.x, last.y);
      context.stroke();
    }
  }
  // Segments as a flat list, x1, y1, x2, y2 for each, in model mm
  strokeSegments(segments, color, width) {
    if (segments.length < 4) {
      return;
    }
    const view = this.paintState().view;
    const context = this.context;
    context.strokeStyle = color;
    context.lineWidth = width;
    context.beginPath();
    for (let index = 0; index + 3 < segments.length; index += 4) {
      const first = view.toScreen({ x: segments[index] ?? 0, y: segments[index + 1] ?? 0 });
      const last = view.toScreen({ x: segments[index + 2] ?? 0, y: segments[index + 3] ?? 0 });
      context.moveTo(first.x, first.y);
      context.lineTo(last.x, last.y);
    }
    context.stroke();
  }
  drawDependencyArrows() {
    const { dependencyArrows, view } = this.paintState();
    const context = this.context;
    for (const arrow of dependencyArrows) {
      const from = view.toScreen(arrow.from);
      const to = view.toScreen(arrow.to);
      const span = Math.hypot(to.x - from.x, to.y - from.y);
      if (span < 3 * LINK_ARROW_GAP) continue;
      const along = { x: (to.x - from.x) / span, y: (to.y - from.y) / span };
      const tip = { x: to.x - along.x * LINK_ARROW_GAP, y: to.y - along.y * LINK_ARROW_GAP };
      const base = { x: tip.x - along.x * LINK_ARROW_HEAD, y: tip.y - along.y * LINK_ARROW_HEAD };
      const wing = { x: -along.y * LINK_ARROW_HEAD / 2, y: along.x * LINK_ARROW_HEAD / 2 };
      const color = css(arrow.dependent ? DEPENDENT_INK : SELECTED_INK);
      context.strokeStyle = color;
      context.lineWidth = LINK_ARROW_WIDTH;
      context.beginPath();
      context.moveTo(from.x + along.x * LINK_ARROW_GAP, from.y + along.y * LINK_ARROW_GAP);
      context.lineTo(tip.x, tip.y);
      context.stroke();
      context.fillStyle = color;
      context.beginPath();
      context.moveTo(tip.x, tip.y);
      context.lineTo(base.x + wing.x, base.y + wing.y);
      context.lineTo(base.x - wing.x, base.y - wing.y);
      context.closePath();
      context.fill();
    }
  }
  drawLayer(scene, tables, dimmed) {
    const state = this.paintState();
    const context = this.context;
    context.lineJoin = "round";
    context.lineCap = "round";
    for (const piece of scene.pieces) {
      if (piece.dimmed !== dimmed || piece.cutLine.length < 2) {
        continue;
      }
      this.tracePolyline(piece.cutLine);
      context.closePath();
      if (piece.id === state.hoverId) {
        context.fillStyle = css(PIECE_HOVER_TINT);
        context.fill();
      }
      const selected = this.isSelected(piece);
      context.strokeStyle = css(selected ? SELECTED_INK : inkFor(piece, CONSTRUCTION_INK));
      context.lineWidth = selected ? 2 : 1;
      context.setLineDash([]);
      context.stroke();
    }
    for (const edge of scene.edges) {
      if (edge.dimmed !== dimmed || edge.line.length < 4) {
        continue;
      }
      const role = tables.roles.get(edge.role);
      let color = INK;
      let width = 2;
      if (edge.role === "construction") {
        color = CONSTRUCTION_INK;
        width = 1;
      } else if (role !== void 0 && role.color !== "") {
        color = hexColor(role.color);
        width = MARKING_LINE_WIDTH;
      }
      color = inkFor(edge, color);
      const gap = edge.slot * COINCIDENT_GAP;
      this.tracePolyline(edge.line, { x: edge.normal.x * gap, y: edge.normal.y * gap });
      if (edge.id === state.hoverId) {
        context.strokeStyle = css(HOVER_HALO);
        context.lineWidth = width + 6;
        context.setLineDash([]);
        context.stroke();
      }
      if (this.isSelected(edge, edge.copyOf)) {
        color = SELECTED_INK;
        width += 1;
      }
      context.strokeStyle = css(color);
      context.lineWidth = width;
      if (edge.role === "construction") {
        context.setLineDash(CONSTRUCTION_DASH.map((length) => length * width));
      } else {
        context.setLineDash((role?.dashes ?? []).map((length) => length * DASH_PIXELS_PER_MILLIMETRE));
      }
      context.stroke();
    }
    context.setLineDash([]);
    for (const piece of scene.pieces) {
      if (piece.dimmed !== dimmed) {
        continue;
      }
      const ink = css(this.isSelected(piece) ? SELECTED_INK : inkFor(piece, CONSTRUCTION_INK));
      this.strokeSegments(piece.marks, ink, PIECE_MARK_WIDTH);
      this.strokeSegments(piece.notches, ink, NOTCH_WIDTH);
      if (!dimmed && (this.isSelected(piece) || piece.id === this.paintState().hoverId)) {
        this.drawChevrons(piece.chevrons, SELECTED_INK);
      }
    }
    for (const marker of scene.markers) {
      if (marker.dimmed === dimmed) {
        this.strokeSegments(marker.strokes, css(this.isSelected(marker) ? SELECTED_INK : inkFor(marker, INK)), 1);
      }
    }
    if (!dimmed) this.drawDependencyArrows();
    for (const point of scene.points) {
      if (point.dimmed !== dimmed) {
        continue;
      }
      const at = state.view.toScreen(point);
      let radius = POINT_RADIUS;
      let color = inkFor(point, INK);
      if (point.id === state.hoverId) {
        context.fillStyle = css(HOVER_HALO);
        context.beginPath();
        context.arc(at.x, at.y, radius + 5, 0, 2 * Math.PI);
        context.fill();
      }
      if (this.isSelected(point, point.copyOf)) {
        color = SELECTED_INK;
        radius += 1.5;
      }
      context.fillStyle = css(color);
      context.beginPath();
      if (point.copyOf === "") {
        context.arc(at.x, at.y, radius, 0, 2 * Math.PI);
      } else {
        radius *= DIAMOND_SCALE;
        context.moveTo(at.x, at.y - radius);
        context.lineTo(at.x + radius, at.y);
        context.lineTo(at.x, at.y + radius);
        context.lineTo(at.x - radius, at.y);
        context.closePath();
      }
      context.fill();
    }
  }
};

// src/ui/canvas.ts
var DRAG_THRESHOLD = 4;
var FLATTEN_PIXELS = 0.25;
var NOTE_HIT_PIXELS = 2;
var POINTS_TO_MM2 = 25.4 / 72;
var FIT_MARGIN = 24;
var ZOOM_UNCHANGED = 0.01;
var ZOOM_SETTLE_MS = 150;
var MIDDLE_BUTTON = 1;
var LEFT_BUTTON = 0;
var RIGHT_BUTTON = 2;
var SNAP_TOOLS = ["point", "line", "curve", "circle", "rectangle", "text", "callout"];
var CLICK_TOOLS = ["piece", "notch"];
var LABEL_MODES = ["contextual", "all", "none"];
var SELECT_TOOL = "select";
function targetParams(item) {
  return /^\d+$/.test(item.id) ? { id: Number(item.id) } : { name: item.name };
}
function numericIds(list) {
  return [...list].filter((id) => /^\d+$/.test(id)).map(Number);
}
var NO_HITS = { ids: [], tip: void 0, handle: void 0 };
function distance2(from, to) {
  return Math.hypot(to.x - from.x, to.y - from.y);
}
function parseGuide(answer) {
  const guide = answer.guide;
  if (!isRecord(guide)) {
    return void 0;
  }
  const number = (name) => numberField(guide, name) ?? 0;
  if (stringField(guide, "kind") === "circle") {
    return { kind: "circle", centre: { x: number("cx"), y: number("cy") }, radius: number("radius") };
  }
  return { kind: "line", from: { x: number("x1"), y: number("y1") }, to: { x: number("x2"), y: number("y2") } };
}
function sameHandle(one, other) {
  return one?.edge === other?.edge && one?.field === other?.field;
}
var PatternCanvas = class {
  document;
  view = new ViewTransform();
  // The role of the edges the drawing tools make, as the role box chooses
  drawRole = "outline";
  element;
  painter;
  tables;
  events;
  tools = /* @__PURE__ */ new Map();
  resizer;
  scenes;
  hovers;
  drags;
  labelQueue;
  handleQueue;
  // The selected curves' handles, and the one under the cursor
  handles = [];
  hoverHandle;
  labelIds = [];
  labelsRevision = 0;
  dependencyArrows = [];
  showDependents = false;
  labelMode = "contextual";
  // Every label shows while the show-labels key is held
  labelsHeld = false;
  // What the tool in use is working with, which is labelled too
  toolIds = [];
  // The objects the formula suggestions in view read, labelled as the tool's are
  suggestionIds = [];
  seamA = [];
  seamB = [];
  noteEditor;
  scene = EMPTY_SCENE;
  selection = /* @__PURE__ */ new Set();
  problemIds = /* @__PURE__ */ new Set();
  hoverId = "";
  snap;
  tool = SELECT_TOOL;
  mode = "idle";
  pointerId;
  pressAt = { x: 0, y: 0 };
  lastAt = { x: 0, y: 0 };
  pressShift = false;
  pressHits = Promise.resolve(NO_HITS);
  // The steps of the gesture under way, run in order
  gesture = Promise.resolve();
  dragId = "";
  // A callout's tip is being dragged: it snaps, and changes nothing until dropped
  dragTip = false;
  draggedTip;
  dragOffset = { x: 0, y: 0 };
  // While a field's formula suggestions are open, dragging its point changes
  // only that field, along the guide drawn while it is dragged
  lockId = "";
  lockField = "";
  fieldGuide;
  // Where the suggestion being hovered would put things
  suggestPreview;
  // A note drawn with the text being typed for it in the Properties tab
  notePreviews;
  previewNote;
  previewNoteId;
  // The pattern shown, set from the document's when made, so the first edit
  // of the pattern the app starts with is not taken for another pattern
  generation;
  // Fit each new scene to the window: from opening a pattern until the user
  // zooms, pans or edits, since its measurements may come after it and
  // bring the rest of it into view
  autoFit = false;
  frame = 0;
  zoomTimer;
  listener = (_document, changes) => {
    this.documentChanged(changes);
  };
  constructor(element2, document2, tables, events) {
    this.element = element2;
    this.document = document2;
    this.generation = document2.state.generation;
    this.tables = tables;
    this.events = events;
    const context = element2.getContext("2d");
    if (context === null) {
      throw new Error("the browser cannot draw on a canvas");
    }
    this.painter = new PatternPainter(context);
    for (const name of SNAP_TOOLS) {
      this.tools.set(name, new SnapTool(this, name));
    }
    for (const name of CLICK_TOOLS) {
      this.tools.set(name, new ClickTool(this, name));
    }
    this.tools.set("seam", new SeamTool(this, "seam"));
    this.noteEditor = new NoteEditor(element2.parentElement ?? window.document.body, document2, (text) => {
      this.events.message(text);
    });
    const fail = (error) => {
      this.report(error);
    };
    this.scenes = new LatestOnly(async (tolerance) => this.loadScene(tolerance), fail);
    this.hovers = new LatestOnly(async (at) => this.updateHover(at), fail);
    this.drags = new LatestOnly(async (at) => this.dragTo(at), fail);
    this.labelQueue = new LatestOnly(async () => this.loadLabels(), fail);
    this.handleQueue = new LatestOnly(async () => this.loadHandles(), fail);
    this.notePreviews = new LatestOnly(async (typed) => this.loadNotePreview(typed), fail);
    document2.addListener(this.listener);
    this.resizer = new ResizeObserver(() => {
      this.resize();
    });
    this.resizer.observe(element2);
    element2.addEventListener("pointerdown", this.pointerDown);
    element2.addEventListener("pointermove", this.pointerMove);
    element2.addEventListener("pointerup", this.pointerUp);
    element2.addEventListener("pointercancel", this.pointerInterrupted);
    element2.addEventListener("lostpointercapture", this.pointerInterrupted);
    element2.addEventListener("pointerleave", this.pointerLeave);
    element2.addEventListener("wheel", this.wheel, { passive: false });
    element2.addEventListener("dblclick", this.doubleClick);
    element2.addEventListener("contextmenu", (event) => {
      event.preventDefault();
    });
  }
  // Stops listening to the document, so a closed canvas is not kept alive
  dispose() {
    this.document.removeListener(this.listener);
    this.resizer.disconnect();
  }
  get selectedIds() {
    return [...this.selection];
  }
  get toolName() {
    return this.tool;
  }
  setTool(name) {
    if (name !== SELECT_TOOL && !this.tools.has(name)) {
      return;
    }
    this.tools.get(this.tool)?.reset();
    this.tool = name;
    this.tools.get(name)?.reset();
    this.hoverId = "";
    this.hoverHandle = void 0;
    this.showSnap(void 0);
    this.events.message(this.tables.tools.find((tool) => tool.name === name)?.hint ?? "");
  }
  // Which tools the canvas has so far
  hasTool(name) {
    return name === SELECT_TOOL || this.tools.has(name);
  }
  // Shows everything, as the Fit command
  fitAll() {
    const bounds = sceneBounds(this.scene);
    if (bounds === void 0) {
      return;
    }
    const scale = this.view.scale;
    this.view.fit(bounds, this.element.clientWidth, this.element.clientHeight, FIT_MARGIN);
    if (Math.abs(this.view.scale - scale) > scale * ZOOM_UNCHANGED) {
      this.zoomed();
    } else {
      this.repaint();
    }
  }
  // Brings the selection into view without zooming in, as when it is chosen in a list
  async revealSelection() {
    const bounds = await this.selectionBounds();
    if (bounds !== void 0) {
      this.autoFit = false;
      this.view.reveal(bounds, this.element.clientWidth, this.element.clientHeight, FIT_MARGIN);
      this.repaint();
    }
  }
  // Fills the window with the selection, as double-clicking it in a list
  async zoomToSelection() {
    const bounds = await this.selectionBounds();
    if (bounds !== void 0) {
      this.autoFit = false;
      this.view.fit(bounds, this.element.clientWidth, this.element.clientHeight, FIT_MARGIN);
      this.zoomed();
    }
  }
  async selectionBounds() {
    const answer = await this.document.read("editor_bounds", { ids: numericIds(this.selection) });
    const [minX, minY, maxX, maxY] = numbersField(answer, "bounds") ?? [];
    if (minX === void 0 || minY === void 0 || maxX === void 0 || maxY === void 0) {
      return void 0;
    }
    return { minX, minY, maxX, maxY };
  }
  // The Delete key, as Edit > Delete on the desktop: refused with the reason
  // while something uses what is selected
  async deleteSelection() {
    if (this.selection.size === 0 || this.mode !== "idle") {
      return;
    }
    this.applyEdit(await this.document.call("editor_delete", { selection: this.selectionParams() }));
  }
  // Tools > Points > Change To on the desktop: the first selected point,
  // placed from the other selected objects in the order they were selected
  async convertPoint(type) {
    if (this.selection.size === 0 || this.mode !== "idle") {
      return;
    }
    this.applyEdit(await this.document.call("editor_convert_point", { selection: this.selectionParams(), type }));
  }
  // Edit > Copy, or Cut, which deletes what was copied: the fragment to put
  // on the clipboard, empty when nothing could be copied
  async copySelection(cut) {
    if (this.mode !== "idle") {
      return "";
    }
    const params = { selection: this.selectionParams() };
    const answer = cut ? await this.document.call("editor_cut", params) : await this.document.read("editor_copy", params);
    this.applyEdit(answer);
    return stringField(answer, "text") ?? "";
  }
  // Edit > Paste: copies of a copied fragment's objects, selected
  async paste(text) {
    if (this.mode !== "idle") {
      return;
    }
    this.applyEdit(await this.document.call("editor_paste", { text }));
  }
  // Like File > Import SVG Stamp on the desktop: anchor to a selection or centre in the view.
  async importStamp(svg, fileName) {
    if (this.mode !== "idle") {
      return void 0;
    }
    const centre = this.view.toModel({ x: this.element.clientWidth / 2, y: this.element.clientHeight / 2 });
    const answer = await this.document.call("editor_import_stamp", {
      svg,
      fileName,
      selection: this.selectionParams(),
      ...centre
    });
    this.applyEdit(answer);
    return answer;
  }
  // The selection as the API takes it: IDs, and a repeat's point by name
  selectionParams() {
    return [...this.selection].map((id) => {
      const point = this.scene.points.find((each) => each.id === id);
      const target = targetParams(point ?? { id, name: id });
      return "id" in target ? target.id : target.name;
    });
  }
  // Shows what an edit to the selection says and selects what it chose
  applyEdit(answer) {
    const message = stringField(answer, "message") ?? "";
    if (message !== "") {
      this.events.message(message);
    }
    if (Array.isArray(answer.select)) {
      this.select(idsField(answer, "select"));
    }
  }
  // Escape: drops a drag, then the tool's step, then the selection
  cancel() {
    if (this.mode === "dragging" || this.mode === "starting") {
      this.cancelDrag();
      return;
    }
    if (this.mode === "toolDragging") {
      this.tools.get(this.tool)?.cancel();
      this.mode = "refused";
      return;
    }
    if (this.mode === "cancelling" || this.tools.get(this.tool)?.cancel() === true) {
      return;
    }
    this.select([]);
  }
  // CanvasToolHost
  select(ids) {
    this.selection = new Set(ids);
    this.events.selectionChanged(ids);
    this.handleQueue.push(0);
    this.relabel();
    this.repaint();
  }
  showToolObjects(ids) {
    if (ids.join(" ") !== this.toolIds.join(" ")) {
      this.toolIds = ids;
      this.relabel();
    }
  }
  showSuggestionObjects(ids) {
    if (ids.join(" ") !== this.suggestionIds.join(" ")) {
      this.suggestionIds = ids;
      this.relabel();
    }
  }
  // An object pointed at outside the canvas, such as a piece in the Garment
  // tab, highlighted as if hovered here; '' takes it away
  showOutsideHover(id) {
    if (id !== this.hoverId) {
      this.hoverId = id;
      this.relabel();
      this.repaint();
    }
  }
  showProblems(ids) {
    this.problemIds = new Set(ids);
    this.repaint();
  }
  showSeamSides(sideA, sideB) {
    this.seamA = sideA;
    this.seamB = sideB;
    this.repaint();
  }
  showSnap(snap) {
    this.snap = snap;
    this.repaint();
  }
  showMessage(text) {
    this.events.message(text);
  }
  // Opens the note's text to type, once the scene shows it
  noteAdded(id) {
    this.editNote(id).catch((error) => {
      this.report(error);
    });
  }
  async editNote(id) {
    await this.scenes.idle();
    const note = this.scene.notes.find((each) => each.id === id);
    if (note !== void 0) {
      const at = this.view.toScreen({ x: note.box.minX, y: note.box.minY });
      await this.noteEditor.open(id, at, note.size * POINTS_TO_MM2 * this.view.scale);
    }
  }
  // Double-clicking a note goes to its text
  doubleClick = (event) => {
    if (this.tool !== SELECT_TOOL) {
      return;
    }
    const at = this.screenAt(event);
    this.objectsAt(at).then((hits) => {
      const id = hits.ids[0];
      if (id !== void 0 && this.scene.notes.some((note) => note.id === id)) {
        this.select([id]);
        this.noteAdded(id);
      }
      return void 0;
    }).catch((error) => {
      this.report(error);
    });
  };
  pointAt(id) {
    return this.scene.points.find((point) => point.id === id);
  }
  fail(error) {
    this.events.failed(error);
  }
  // The objects labelled now, as Export Draft SVG writes them
  get shownLabels() {
    return this.labelIds;
  }
  get labels() {
    return this.labelMode;
  }
  set labels(mode) {
    this.labelMode = mode;
    this.relabel();
  }
  // The show-labels key held or let go
  holdLabels(held) {
    if (held !== this.labelsHeld) {
      this.labelsHeld = held;
      this.relabel();
    }
  }
  // A key for the tool in use, such as Tab and Enter for the Seam tool; true when it took it
  toolKeyDown(event) {
    return this.tools.get(this.tool)?.keyDown(event) ?? false;
  }
  // Drawing
  setDependents(show) {
    this.showDependents = show;
    this.relabel();
  }
  relabel() {
    this.labelsRevision += 1;
    this.labelQueue.push(0);
  }
  async loadLabels() {
    const revision = this.labelsRevision;
    const answer = await this.document.read("editor_label_keys", {
      mode: this.labelsHeld ? "all" : this.labelMode,
      selection: numericIds(this.selection),
      hover: /^\d+$/.test(this.hoverId) ? Number(this.hoverId) : null,
      tool: numericIds(this.toolIds),
      suggestions: numericIds(this.suggestionIds),
      links: true,
      dependents: this.showDependents
    });
    if (revision !== this.labelsRevision) return;
    this.dependencyArrows = recordsField(answer, "links").flatMap((link) => {
      const fromX = numberField(link, "fromX");
      const fromY = numberField(link, "fromY");
      const toX = numberField(link, "toX");
      const toY = numberField(link, "toY");
      if (fromX === void 0 || fromY === void 0 || toX === void 0 || toY === void 0) return [];
      return [{ from: { x: fromX, y: fromY }, to: { x: toX, y: toY }, dependent: link.dependent === true }];
    });
    this.labelIds = idsField(answer, "objects");
    this.repaint();
  }
  async loadHandles() {
    const answer = await this.document.read("editor_handles", { selection: numericIds(this.selection) });
    this.handles = parseHandles(answer);
    this.repaint();
  }
  repaint() {
    if (this.frame !== 0) {
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  }
  paint() {
    const box = this.mode === "boxing" ? [this.pressAt, this.lastAt] : void 0;
    this.painter.beginFrame(this.element.clientWidth, this.element.clientHeight, {
      dependencyArrows: this.dependencyArrows,
      view: this.view,
      selection: this.selection,
      problemIds: this.problemIds,
      hoverId: this.hoverId,
      snap: this.snap,
      box,
      labelIds: this.labelIds,
      seamA: this.seamA,
      seamB: this.seamB,
      handles: this.handles,
      hoverHandle: this.hoverHandle,
      tipHandles: this.tool === SELECT_TOOL,
      draggedTip: this.draggedTip,
      fieldGuide: this.mode === "dragging" ? this.fieldGuide : void 0,
      suggestPreview: this.suggestPreview
    });
    this.painter.drawGrid(this.scene.unit);
    this.painter.drawPattern(this.scene, this.tables);
    this.painter.drawSeams(this.scene);
    const preview = this.previewNote;
    this.painter.drawNotes(
      preview === void 0 ? this.scene : { ...this.scene, notes: this.scene.notes.map((note) => note.id === preview.id ? preview : note) }
    );
    if (this.tool === SELECT_TOOL) {
      this.painter.drawHandles();
    }
    this.painter.drawLabels(this.scene);
    this.painter.drawSnap();
    this.painter.drawBox();
    this.painter.drawFieldGuide();
    this.painter.drawSuggestPreview();
    this.events.painted(this.view, this.scene.unit);
  }
  // While a field's formula suggestions are open, dragging its point changes
  // only that field; empty strings unlock
  setFieldLock(id, field) {
    this.lockId = id;
    this.lockField = field;
  }
  // Draws the note with the text being typed for it, or as it is when undefined
  showNoteText(id, text = "") {
    this.previewNoteId = id;
    if (id === void 0) {
      this.notePreviews.clear();
      this.scenes.idle().then(() => {
        if (this.previewNoteId === void 0 && this.previewNote !== void 0) {
          this.previewNote = void 0;
          this.repaint();
        }
        return void 0;
      }).catch((error) => {
        this.report(error);
      });
      return;
    }
    this.notePreviews.push({ id, text });
  }
  async loadNotePreview(typed) {
    if (typed === void 0) {
      return;
    }
    const answer = await this.document.read("editor_note_preview", {
      id: Number(typed.id),
      text: typed.text,
      fileName: this.document.fileName
    });
    const note = answer.note;
    if (this.previewNoteId !== typed.id) {
      return;
    }
    this.previewNote = isRecord(note) ? parseNote(note) : void 0;
    this.repaint();
  }
  // A hovered suggestion's ghosts, or undefined to take them away
  showSuggestPreview(preview) {
    this.suggestPreview = preview;
    this.repaint();
  }
  resize() {
    const ratio = window.devicePixelRatio;
    this.element.width = Math.round(this.element.clientWidth * ratio);
    this.element.height = Math.round(this.element.clientHeight * ratio);
    this.element.getContext("2d")?.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.repaint();
  }
  // The scene
  documentChanged(changes) {
    if (this.document.state.generation !== this.generation) {
      this.generation = this.document.state.generation;
      this.dependencyArrows = [];
      this.labelsRevision += 1;
      this.autoFit = true;
      this.noteEditor.close();
      this.selection.clear();
      this.problemIds.clear();
      this.events.selectionChanged([]);
    } else if (changes.has("pattern") && !changes.has("measurements")) {
      this.autoFit = false;
    }
    if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements") || changes.has("view")) {
      this.reloadScene();
    }
  }
  reloadScene() {
    this.scenes.push(this.view.pixelsToMM(FLATTEN_PIXELS));
  }
  async loadScene(tolerance) {
    this.scene = parseScene(await this.document.read("editor_scene", { tolerance, fileName: this.document.fileName }));
    if (this.autoFit) {
      this.fitAll();
    }
    const shown = new Set(
      [...this.scene.pieces, ...this.scene.edges, ...this.scene.seams, ...this.scene.notes, ...this.scene.points].map(
        (item) => item.id
      )
    );
    const kept = [...this.selection].filter((id) => shown.has(id));
    if (kept.length !== this.selection.size) {
      this.select(kept);
    }
    this.tools.get(this.tool)?.sceneChanged();
    this.handleQueue.push(0);
    this.relabel();
    this.repaint();
  }
  zoomed() {
    this.repaint();
    if (this.zoomTimer !== void 0) {
      clearTimeout(this.zoomTimer);
    }
    this.zoomTimer = setTimeout(() => {
      this.zoomTimer = void 0;
      this.reloadScene();
    }, ZOOM_SETTLE_MS);
  }
  // Input
  screenAt(event) {
    const bounds = this.element.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }
  async objectsAt(at) {
    const model = this.view.toModel(at);
    const radius = this.view.pixelsToMM(SNAP_RADIUS);
    const answer = await this.document.read("editor_objects_at", {
      x: model.x,
      y: model.y,
      pointRadius: radius,
      edgeRadius: radius,
      noteMargin: this.view.pixelsToMM(NOTE_HIT_PIXELS),
      fileName: this.document.fileName,
      selection: numericIds(this.selection)
    });
    const handle = answer.handle;
    return {
      ids: idsField(answer, "objects"),
      tip: idField(answer, "tip"),
      handle: parseHandle(isRecord(handle) ? handle : void 0)
    };
  }
  pointerDown = (event) => {
    if (this.mode !== "idle" || this.pointerId !== void 0) {
      return;
    }
    const at = this.screenAt(event);
    this.pressAt = at;
    this.lastAt = at;
    if (event.button === MIDDLE_BUTTON) {
      this.mode = "panning";
      this.autoFit = false;
    } else if (event.button === RIGHT_BUTTON) {
      this.tools.get(this.tool)?.cancel();
      return;
    } else if (event.button === LEFT_BUTTON) {
      this.mode = "pressed";
      this.pressShift = event.shiftKey;
      if (this.tool === SELECT_TOOL) {
        this.pressHits = this.objectsAt(at);
        this.pressHits.catch(() => void 0);
      }
    } else {
      return;
    }
    this.pointerId = event.pointerId;
    this.element.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  pointerMove = (event) => {
    if (this.pointerId !== event.pointerId && (this.pointerId !== void 0 || this.mode !== "idle")) {
      return;
    }
    const at = this.screenAt(event);
    const previous = this.lastAt;
    this.lastAt = at;
    this.events.pointerAt(this.view.toModel(at));
    switch (this.mode) {
      case "idle":
        if (this.tool === SELECT_TOOL) {
          this.hovers.push(at);
        } else {
          this.tools.get(this.tool)?.move(at);
        }
        break;
      case "panning":
        this.view.pan(at.x - previous.x, at.y - previous.y);
        this.repaint();
        break;
      case "pressed":
        if (this.tool === SELECT_TOOL && distance2(this.pressAt, at) > DRAG_THRESHOLD) {
          this.mode = "starting";
          this.gesture = this.gesture.then(async () => this.startDragOrBox());
        } else if (this.tool !== SELECT_TOOL && distance2(this.pressAt, at) > DRAG_THRESHOLD && this.tools.get(this.tool)?.dragStart(this.pressAt) === true) {
          this.mode = "toolDragging";
          this.tools.get(this.tool)?.dragMove(at);
        }
        break;
      case "toolDragging":
        this.tools.get(this.tool)?.dragMove(at);
        break;
      case "dragging":
        this.drags.push(at);
        break;
      case "boxing":
        this.repaint();
        break;
      case "starting":
      case "cancelling":
      case "refused":
        break;
    }
  };
  pointerUp = (event) => {
    if (this.pointerId !== event.pointerId) {
      return;
    }
    this.pointerId = void 0;
    const at = this.screenAt(event);
    this.lastAt = at;
    switch (this.mode) {
      case "panning":
      case "refused":
        this.mode = "idle";
        break;
      case "toolDragging":
        this.mode = "idle";
        this.tools.get(this.tool)?.dragEnd(at);
        break;
      case "pressed":
        this.mode = "idle";
        if (this.tool === SELECT_TOOL) {
          const shift = this.pressShift;
          this.gesture = this.gesture.then(async () => this.clickSelect(shift));
        } else {
          this.tools.get(this.tool)?.click(at, this.pressShift);
        }
        break;
      case "starting":
      case "dragging":
      case "boxing":
        this.gesture = this.gesture.then(async () => this.finishGesture());
        break;
      case "cancelling":
      case "idle":
        break;
    }
    this.gesture = this.gesture.catch((error) => {
      this.mode = "idle";
      this.report(error);
    });
  };
  pointerInterrupted = (event) => {
    if (this.pointerId !== event.pointerId) {
      return;
    }
    this.pointerId = void 0;
    if (this.mode === "starting" || this.mode === "dragging") {
      this.cancelDrag();
    } else if (this.mode === "toolDragging") {
      this.tools.get(this.tool)?.cancel();
      this.mode = "idle";
    } else if (this.mode !== "cancelling") {
      this.mode = "idle";
      this.repaint();
    }
  };
  cancelDrag() {
    this.mode = "cancelling";
    this.drags.clear();
    this.gesture = this.gesture.then(async () => this.endDrag(true)).catch((error) => {
      this.report(error);
    }).finally(() => {
      this.mode = this.pointerId === void 0 ? "idle" : "refused";
      this.repaint();
    });
  }
  pointerLeave = () => {
    this.events.pointerAt(void 0);
    if (this.mode === "idle") {
      this.hovers.clear();
      this.tools.get(this.tool)?.leave();
      if (this.hoverId !== "" || this.hoverHandle !== void 0) {
        this.hoverId = "";
        this.hoverHandle = void 0;
        this.repaint();
      }
    }
  };
  wheel = (event) => {
    event.preventDefault();
    this.autoFit = false;
    this.view.zoomAt(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, this.screenAt(event));
    this.zoomed();
  };
  async updateHover(at) {
    const hits = await this.objectsAt(at);
    if (!sameHandle(hits.handle, this.hoverHandle)) {
      this.hoverHandle = hits.handle;
      this.repaint();
    }
    const id = hits.ids[0] ?? "";
    if (id !== this.hoverId) {
      this.hoverId = id;
      this.relabel();
      this.repaint();
    }
  }
  async clickSelect(toggle) {
    const hits = await this.pressHits;
    if (hits.tip !== void 0 || hits.handle !== void 0) {
      return;
    }
    const id = hits.ids[0];
    if (id === void 0) {
      if (!toggle) {
        this.select([]);
      }
      return;
    }
    if (!toggle) {
      this.select([id]);
    } else if (this.selection.has(id)) {
      this.select([...this.selection].filter((each) => each !== id));
    } else {
      this.select([...this.selection, id]);
    }
  }
  // A press on a handle, a point or a note drags it; anywhere else draws a selection box
  async startDragOrBox() {
    const hits = await this.pressHits;
    if (this.mode !== "starting") {
      return;
    }
    if (hits.tip !== void 0) {
      this.dragTip = true;
      await this.beginDrag(hits.tip, { id: Number(hits.tip), tip: true }, this.view.toModel(this.pressAt));
      return;
    }
    if (hits.handle !== void 0) {
      await this.startHandleDrag(hits.handle);
      return;
    }
    const id = hits.ids[0];
    const note = this.scene.notes.find((each) => each.id === id);
    const point = note === void 0 ? this.scene.points.find((each) => each.id === id) : { id: note.id, name: note.name, x: note.box.minX, y: note.box.minY };
    if (point === void 0) {
      this.mode = "boxing";
      this.repaint();
      return;
    }
    const params = { ...targetParams(point) };
    if (point.id === this.lockId && note === void 0) {
      params.field = this.lockField;
    }
    await this.beginDrag(point.id, params, point);
  }
  async startHandleDrag(handle) {
    const shown = this.handles.find((each) => each.edge === handle.edge && each.field === handle.field);
    if (shown === void 0) {
      this.mode = "idle";
      return;
    }
    await this.beginDrag(handle.edge, { id: Number(handle.edge), handle: handle.field }, shown.at);
  }
  // Opens the drag in the engine, keeping the press's offset from where the object is
  async beginDrag(id, params, from) {
    try {
      this.fieldGuide = parseGuide(await this.document.call("editor_drag_begin", params));
    } catch (error) {
      if (this.mode === "starting") {
        this.mode = "refused";
      }
      this.dragTip = false;
      throw error;
    }
    this.dragId = id;
    const pressed = this.view.toModel(this.pressAt);
    this.dragOffset = { x: from.x - pressed.x, y: from.y - pressed.y };
    if (this.mode !== "starting") {
      return;
    }
    this.mode = "dragging";
    this.hoverId = "";
    this.drags.push(this.lastAt);
  }
  async dragTo(at) {
    if (this.dragId === "") {
      return;
    }
    const model = this.view.toModel(at);
    if (this.dragTip) {
      await this.tipTo(model);
      return;
    }
    const answer = await this.document.call("editor_drag_to", {
      x: model.x + this.dragOffset.x,
      y: model.y + this.dragOffset.y
    });
    this.fieldGuide = parseGuide(answer);
    if (booleanField(answer, "moved") === false) {
      this.events.message(stringField(answer, "reason") ?? "");
    }
  }
  // Shows where the tip snaps and the leader to it, and says what it would point at
  async tipTo(model) {
    const answer = await this.document.read("editor_drag_to", {
      x: model.x,
      y: model.y,
      radius: this.view.pixelsToMM(SNAP_RADIUS),
      fileName: this.document.fileName
    });
    const snapped = { x: numberField(answer, "x") ?? model.x, y: numberField(answer, "y") ?? model.y };
    this.draggedTip = { id: this.dragId, at: snapped, leaderStrokes: numbersField(answer, "leaderStrokes") ?? [] };
    this.showSnap({ kind: SNAP_KINDS.find((each) => each === stringField(answer, "kind")) ?? "free", at: snapped });
    this.events.message(stringField(answer, "message") ?? "");
  }
  // Ends the drag once its last move has run; a cancel drops moves still waiting
  async endDrag(cancel) {
    if (cancel) {
      this.drags.clear();
    }
    await this.drags.idle();
    const id = this.dragId;
    this.dragId = "";
    const tip = this.dragTip;
    this.dragTip = false;
    this.fieldGuide = void 0;
    if (id === "") {
      return;
    }
    try {
      await this.document.call(cancel ? "editor_drag_cancel" : "editor_drag_end");
    } finally {
      if (tip) {
        this.draggedTip = void 0;
        this.showSnap(void 0);
      }
    }
    if (!cancel && !this.selection.has(id)) {
      this.select([id]);
    }
  }
  async finishGesture() {
    const mode = this.mode;
    if (mode === "cancelling") {
      return;
    }
    this.mode = "idle";
    if (mode === "dragging") {
      this.drags.push(this.lastAt);
      await this.endDrag(false);
    } else if (mode === "boxing") {
      await this.selectBox(this.pressShift);
    }
    this.repaint();
  }
  async selectBox(add) {
    const first = this.view.toModel(this.pressAt);
    const last = this.view.toModel(this.lastAt);
    const answer = await this.document.read("editor_objects_in_box", {
      minX: Math.min(first.x, last.x),
      minY: Math.min(first.y, last.y),
      maxX: Math.max(first.x, last.x),
      maxY: Math.max(first.y, last.y)
    });
    const ids = idsField(answer, "objects");
    this.select(add ? [.../* @__PURE__ */ new Set([...this.selection, ...ids])] : ids);
  }
  report(error) {
    if (error instanceof EngineError) {
      this.events.message(error.message);
    } else {
      this.events.failed(error);
    }
  }
};

// src/ui/download.ts
function downloadText(fileName, text, type = "application/json") {
  downloadBlob(fileName, new Blob([text], { type }));
}
function downloadBlob(fileName, blob) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(link.href);
}
function baseName(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}
function pdfBlob(base64) {
  return new Blob([Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))], {
    type: "application/pdf"
  });
}
var OPENED_PDF_MS = 6e4;
function deliverPdf(tab, name, blob) {
  if (tab === void 0 || tab === null) {
    downloadBlob(name, blob);
    return tab === void 0 ? "downloaded" : "blocked";
  }
  const address = URL.createObjectURL(blob);
  tab.location.href = address;
  setTimeout(() => {
    URL.revokeObjectURL(address);
  }, OPENED_PDF_MS);
  return "opened";
}

// src/ui/browserStore.ts
var DATABASE = "opensloper-files";
var VERSION = 2;
var FOLDERS_STORE = "folders";
var WORK_STORE = "work";
var STORES = [FOLDERS_STORE, WORK_STORE];
async function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.addEventListener("upgradeneeded", () => {
      for (const store of STORES) {
        if (!request.result.objectStoreNames.contains(store)) {
          request.result.createObjectStore(store, { autoIncrement: true });
        }
      }
    });
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error(`cannot open ${DATABASE}`));
    });
  });
}
async function inStore(store, mode, makeRequest) {
  const database = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(store, mode);
      const request = makeRequest(transaction.objectStore(store));
      transaction.addEventListener("complete", () => {
        resolve(request.result);
      });
      transaction.addEventListener("error", () => {
        reject(transaction.error ?? new Error(`cannot use ${store}`));
      });
    });
  } finally {
    database.close();
  }
}
async function allRecords(store) {
  return inStore(store, "readonly", (objects) => objects.getAll());
}
async function putRecord(store, value, key) {
  await inStore(store, "readwrite", (objects) => objects.put(value, key));
}
async function deleteRecord(store, key) {
  await inStore(store, "readwrite", (objects) => objects.delete(key));
}

// src/ui/autosave.ts
var WORK_FOLDER = "work";
var DELAY_MS = 1e3;
var LOCK_PREFIX = "opensloper-work-";
var REFUSED = -32e3;
function isWork(value) {
  return isRecord(value) && typeof value.id === "string" && typeof value.app === "string" && typeof value.time === "number" && Array.isArray(value.names);
}
function canWriteFiles() {
  return typeof navigator.storage.getDirectory === "function" && typeof FileSystemFileHandle.prototype.createWritable === "function";
}
async function workFolder(id, create) {
  const root = await navigator.storage.getDirectory();
  const work = await root.getDirectoryHandle(WORK_FOLDER, { create });
  return work.getDirectoryHandle(id, { create });
}
async function writeFile(folder, name, text) {
  const stream = await (await folder.getFileHandle(name, { create: true })).createWritable();
  await stream.write(text);
  await stream.close();
}
async function readFile(folder, name) {
  return (await (await folder.getFileHandle(name)).getFile()).text();
}
async function lockFree(id) {
  if (typeof navigator.locks === "undefined") {
    return true;
  }
  return navigator.locks.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => lock !== null);
}
var Autosave = class {
  id = crypto.randomUUID();
  app;
  document;
  snapshot;
  files;
  kept;
  timer;
  // One write or removal at a time, in order
  queue = Promise.resolve();
  hasWork = false;
  // Writes waiting or under way, which a save must follow with a removal
  writes = 0;
  // App names the app; snapshot gives the document's texts from the engine
  // or undefined if the document was replaced while it was being read;
  // files says what the app knows of the document's files; kept hears when
  // the tab's work is written or removed
  constructor(app, document2, snapshot, files, kept) {
    this.app = app;
    this.document = document2;
    this.snapshot = snapshot;
    this.files = files;
    this.kept = kept;
  }
  // Holds the tab's lock and keeps its work from now on
  start() {
    if (typeof navigator.locks !== "undefined") {
      void navigator.locks.request(LOCK_PREFIX + this.id, async () => new Promise(() => void 0));
    }
    this.document.addListener(() => {
      this.changed();
    });
    window.addEventListener("pagehide", () => {
      if (this.timer !== void 0) {
        void this.flush();
      }
    });
  }
  // Work left by tabs that have closed, the newest first
  async leftOver() {
    let records;
    try {
      records = await allRecords(WORK_STORE);
    } catch {
      return [];
    }
    const others = records.filter(isWork).filter((work) => work.app === this.app && work.id !== this.id);
    const free = await Promise.all(others.map(async (work) => lockFree(work.id)));
    return others.filter((_work, index) => free[index] === true).sort((one, other) => other.time - one.time);
  }
  async texts(work) {
    const kept = work.texts;
    if (kept !== void 0) {
      return new Map(work.names.map((name, index) => [name, kept[index] ?? ""]));
    }
    const folder = await workFolder(work.id, false);
    const texts = await Promise.all(work.names.map(async (_name, index) => readFile(folder, String(index))));
    return new Map(work.names.map((name, index) => [name, texts[index] ?? ""]));
  }
  // Removes work left over, once opened again or dropped
  async discard(work) {
    await this.removeWork(work.id);
  }
  // Writes the work now, as the tab closes, rather than after the delay;
  // resolves once it is written
  async flush() {
    if (this.timer !== void 0) {
      clearTimeout(this.timer);
      this.timer = void 0;
    }
    this.enqueueWrite();
    await this.queue;
  }
  changed() {
    const waited = this.timer !== void 0;
    if (this.timer !== void 0) {
      clearTimeout(this.timer);
      this.timer = void 0;
    }
    if (!this.document.state.modified) {
      if (this.hasWork || waited || this.writes > 0) {
        this.enqueue(async () => this.removeOwn());
      }
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = void 0;
      this.enqueueWrite();
    }, DELAY_MS);
  }
  enqueueWrite() {
    this.writes++;
    this.enqueue(async () => {
      try {
        await this.keep();
      } finally {
        this.writes--;
      }
    });
  }
  enqueue(job) {
    this.queue = this.queue.then(job).catch((error) => {
      console.warn("work in progress not kept", error);
    });
  }
  async keep() {
    if (!this.document.state.modified) {
      return;
    }
    let texts;
    try {
      texts = await this.snapshot();
    } catch (error) {
      if (error instanceof EngineError && error.code === REFUSED) {
        return;
      }
      throw error;
    }
    if (texts === void 0) {
      return;
    }
    const names = [...texts.keys()];
    const work = {
      id: this.id,
      app: this.app,
      time: Date.now(),
      names,
      ...this.files()
    };
    if (canWriteFiles()) {
      const folder = await workFolder(this.id, true);
      for (const [index, text] of [...texts.values()].entries()) {
        await writeFile(folder, String(index), text);
      }
    } else {
      work.texts = [...texts.values()];
    }
    await putRecord(WORK_STORE, work, this.id);
    this.hasWork = true;
    this.kept(true);
  }
  async removeOwn() {
    if (this.document.state.modified) {
      return;
    }
    await this.removeWork(this.id);
    this.hasWork = false;
    this.kept(false);
  }
  async removeWork(id) {
    await deleteRecord(WORK_STORE, id);
    if (canWriteFiles()) {
      try {
        const root = await navigator.storage.getDirectory();
        await (await root.getDirectoryHandle(WORK_FOLDER)).removeEntry(id, { recursive: true });
      } catch {
      }
    }
  }
};

// src/ui/strings.ts
var STRINGS = {
  appName: "OpenSloper",
  loading: "Loading the engine\u2026",
  untitled: "Untitled",
  open: "Open\u2026",
  openHint: "Open a pattern, with its measurement file if you have it",
  measurements: "Measurements\u2026",
  measurementsHint: "Choose the measurement file for the pattern",
  save: "Save",
  saveHint: "Download the pattern file",
  saveToFileHint: "Save the pattern to its file",
  saveAs: "Save as\u2026",
  saveAsHint: "Save the pattern to another file",
  saved: (name) => `Saved ${name}`,
  importStamp: "Import SVG Stamp\u2026",
  stampTooLarge: (limit) => `The file is too large for a stamp: at most ${String(limit)} MB`,
  stampAdded: (name) => `Added the stamp ${name}`,
  stampWarnings: (warnings) => `The stamp was added, drawn differently from the file:

${warnings.join("\n")}`,
  exportDraft: "Export SVG",
  exportDraftHint: "Download the draft as SVG, as the canvas shows it",
  exportedDraft: (name) => `Downloaded ${name}`,
  print: "Print\u2026",
  printHint: "Print the pieces at full size, tiled on pages",
  printTitle: "Print",
  printAbout: "Every piece is laid out and tiled on pages at full size, with a cover showing a test square and how the pages join, as the publish app prints a new layout. Print the PDF at 100% (actual size), and check the test square.",
  printPaper: "Paper",
  printOpen: "Open to print",
  printOpenHint: "Open the PDF in the browser, to print from there",
  printDownload: "Download PDF",
  printDownloadHint: "Download the PDF to print later or take to a print shop",
  printClose: "Close",
  printMaking: "Making the PDF\u2026",
  printOpened: "The PDF opened in a new tab: print it at 100% (actual size)",
  printDownloaded: (name) => `Downloaded ${name}: print it at 100% (actual size)`,
  printBlocked: (name) => `The browser would not open a tab, so ${name} was downloaded instead`,
  writeRefused: (name) => `OpenSloper was not allowed to write ${name}`,
  // The kinds of file the pickers offer
  patternFiles: "OpenSloper pattern",
  measurementFiles: "OpenSloper measurements",
  layoutFileType: "OpenSloper layout",
  // When the measurement file is not among those the browser lets the page read
  findMeasurements: (file) => `The pattern uses the measurement file ${file}: find it in the folder that holds them, or choose it with Measurements\u2026`,
  findMeasurementsButton: "Find it\u2026",
  // A new version of the app, which the service worker has ready
  update: "Update",
  updateHint: "A new version of OpenSloper is ready: reload into it. Work not saved is kept and offered again.",
  // Work in progress a closed tab left
  workLeftOver: (name, when) => `Unsaved work on ${name} from ${when} was kept`,
  workOpen: "Open it",
  workDiscard: "Discard",
  workOpened: (name) => `Opened the unsaved work on ${name}; save it to keep it`,
  discardChanges: "The pattern has changes not saved. Drop them?",
  undo: "Undo",
  redo: "Redo",
  delete: "Delete",
  cut: "Cut",
  cutHint: (keys) => `Cut the selected points and edges (${keys})`,
  copy: "Copy",
  copyHint: (keys) => `Copy the selected points and edges (${keys})`,
  paste: "Paste",
  pasteHint: (keys) => `Paste copies of what was copied (${keys})`,
  nothingToPaste: "Nothing to paste: copy points and edges first",
  deleteHint: "Delete the selected objects (Delete)",
  undoStep: (step) => `Undo ${step}`,
  redoStep: (step) => `Redo ${step}`,
  fit: "Fit",
  fitHint: "Fit everything in the window",
  rulers: "Rulers",
  dependents: "Dependents",
  dependentsHint: "Show arrows to objects that read the selection or hovered object",
  rulersHint: (keys) => `Show or hide the rulers (${keys})`,
  drawRoleHint: "The role of the lines and shapes drawn next",
  labelsHint: "Which objects are labelled",
  changePointTo: "Change point to\u2026",
  changePointHint: "Change the first selected point to another type, placed from the other selected objects in the order you selected them",
  labelsContextual: "Labels: contextual",
  labelsAll: (holdKeys) => `Labels: all (hold ${holdKeys})`,
  labelsNone: "Labels: none",
  opened: (name, objects) => `Opened ${name}: ${String(objects)} objects`,
  needsMeasurements: (file) => `The pattern uses the measurement file ${file}: choose it with Measurements\u2026`,
  measurementsUsed: (name) => `Measurements from ${name}`,
  notAPattern: (name) => `${name} is not a pattern file (.sloper)`,
  failed: (reason) => `Something went wrong: ${reason}`,
  examples: "Examples\u2026",
  examplesHint: "Open an example pattern from the user guide, with its measurements",
  // The example patterns, by their place in examples/, as the user guide names them
  exampleCaptions: [
    ["skirt-block/skirt-block.sloper", "Skirt block (tutorial)"],
    ["skirt-block/skirt-darts.sloper", "Skirt block: darts"],
    ["skirt-block/skirt-zip.sloper", "Skirt block: zip"],
    ["skirt-block/skirt-hem.sloper", "Skirt block: hem"],
    ["bodice-block/bodice-block.sloper", "Bodice block (tutorial)"],
    ["bodice-block/bodice-facing.sloper", "Bodice block: facing"],
    ["bodice-block/bodice-buttons.sloper", "Bodice block: buttons"],
    ["bodice-curve-paths/bodice-curve-paths.sloper", "Bodice block with curve paths"],
    ["circle-skirt/circle-skirt.sloper", "Circle skirt"],
    ["tote-bag/tote-bag.sloper", "Tote bag"],
    ["card-wallet/card-wallet.sloper", "Card wallet"]
  ],
  exampleMissing: (name) => `The example ${name} could not be fetched`,
  // The side panel's tabs
  showSidePanel: "Show side panel",
  hideSidePanel: "Hide side panel",
  tabProperties: "Properties",
  tabObjects: "Objects",
  tabVariables: "Variables",
  tabMeasurements: "Measurements",
  tabFeatures: "Features",
  tabMaterials: "Materials",
  tabGarment: "Garment",
  tabProblems: "Problems",
  tabProblemsCount: (count) => `Problems (${String(count)})`,
  // The Problems tab
  problemsNone: "No problems",
  // The Garment tab, as the desktop's Sloper.UI.GarmentPanel
  garmentAllMaterials: "All materials",
  garmentMaterialHint: "Which material's pieces to show",
  garmentFollow: "Follow canvas",
  garmentFollowHint: "Use the canvas's zoom and pan",
  garmentExport: "Export\u2026",
  garmentExportHint: "Download the Garment view as SVG or PNG",
  garmentExportTitle: "Export the Garment view",
  garmentExportSVG: "SVG, at true size",
  garmentExportPNG: "PNG image",
  garmentPNGWidth: "Width in pixels",
  garmentPNGWidthRange: (low, high) => `The width must be from ${String(low)} to ${String(high)} pixels`,
  garmentExportButton: "Export",
  garmentExportCancel: "Cancel",
  garmentExported: (name) => `Downloaded ${name}`,
  garmentPNGFailed: "The browser could not draw the Garment view as PNG",
  garmentNoPieces: "No pieces to show. Make pieces on the canvas to see them here as sewn.",
  garmentNoPiecesOfMaterial: "No pieces of this material.",
  // The Materials tab and dialog
  materialColour: "Colour",
  materialName: "Material",
  materialFill: "Fill",
  materialAllowance: "Allowance",
  materialSize: "Size",
  materialCutList: "Cut list",
  materialEdit: "Edit\u2026",
  materialEditHint: "Add, rename, recolour or delete materials",
  materialsTitle: "Materials",
  materialsNew: "New",
  materialsNewHint: "Add a material",
  materialsDelete: "Delete",
  materialsDeleteHint: "Delete this material, if no piece is cut from it",
  materialsName: "Name",
  materialsColour: "Colour",
  materialsFill: "Fill",
  materialsAllowance: "Allowance",
  materialsAllowanceHint: "The seam allowance a piece takes when it goes on this material; empty for none",
  materialsWidth: "Width",
  materialsWidthHint: "How wide the material is; empty for no size. A piece wider than this is a problem",
  materialsLength: "Length",
  materialsLengthHint: "How long a sheet of it is, with a width; empty for a roll",
  materialsTurns: "Allow quarter turns (no grain)",
  materialsTurnsHint: "Pieces may lie a quarter turn round on it, as on felt, foam or most leather boards",
  materialsFabric: "Fabric",
  materialsFabricHint: "How it drapes in Blender, from the drape app: its weight and how stiff it is",
  materialsClose: "Close",
  featuresApply: "Apply",
  listSearch: "Search",
  objectsFilter: "Which objects",
  objectsAll: "All objects",
  objectsPoints: "Points",
  objectsEdges: "Edges",
  objectsPieces: "Pieces",
  objectsNotes: "Notes",
  objectsProblems: "Problems",
  columnName: "Name",
  columnOperation: "Operation",
  columnValue: "Value",
  columnState: "State",
  columnFormulas: "Formulas",
  columnFormula: "Formula",
  columnDescription: "Description",
  variablesAdd: "Add",
  variablesDelete: "Delete",
  variablesImport: "Import\u2026",
  variablesImportHint: "Import the variables of another pattern file, keeping those this pattern has",
  measurementsKey: "Key",
  measurementsValue: "Value (mm)",
  measurementsMissing: "Missing",
  measurementsSetTitle: "Measurement set",
  measurementsNoSet: "No measurement set",
  measurementsSize: "Size",
  measurementsAdd: "Add",
  measurementsSave: "Save",
  measurementsSaveHint: "Make the edits in bold to the measurement set and save its file",
  measurementsRevert: "Revert",
  measurementsRevertHint: "Drop the edits in bold",
  measurementsEdited: (key) => `${key} *`,
  // A new set's file, when the pattern has no name to give it
  measurementsNewFile: "measurements",
  measurementsTestTitle: "Test sizes",
  measurementsTestHint: "Tries the pattern with every measurement larger or smaller, 1% a step. Nothing is saved.",
  measurementsTest: (state) => `Test size: ${state}`,
  measurementsTestOff: "0%",
  measurementsTestOn: (percent) => `${percent}%, editing paused`,
  measurementsTestPaused: "Save or revert the edits to try other sizes",
  measurementsTestReset: "Reset",
  // The Properties tab's formula suggestions
  suggestHint: "Suggest formulas that give this value (Alt+Down)",
  suggestNone: (tolerance) => `No formulas within ${tolerance}; the nearest:`,
  suggestSizeRange: (first, last, range) => `${first}\u2013${last}: ${range}`,
  suggestNoValue: "-",
  discardMeasurementEdits: "The measurement edits in bold are not saved. Drop them?",
  // Shown in the title while the pattern has changes not saved
  modifiedMark: "\u2022",
  // The Publish app, as Sloper.Publish.MainForm
  publishName: "OpenSloper Publish",
  publishOpenHint: "Open a layout with its patterns and measurement files, or patterns to start a layout",
  layoutFiles: "OpenSloper layouts and patterns",
  notALayout: (name) => `${name} is not a layout (.slayout) or pattern file (.sloper)`,
  layoutOpened: (name) => `Opened ${name}`,
  publishExamplesHint: "Open an example layout",
  publishExampleCircleSkirt: "Circle skirt",
  layoutStarted: (name) => `Started a layout for ${name}`,
  layoutNeedsFiles: (files) => `The layout needs ${files.join(", ")}: open them with the layout or pattern`,
  noProblems: "No problems",
  problemsHint: "Click to list the problems",
  previewCover: "Cover",
  fitPages: "Fit Pages",
  fitPagesHint: "Show every page",
  zoomIn: "Zoom In",
  zoomInHint: "Zoom in on the middle",
  zoomOut: "Zoom Out",
  zoomOutHint: "Zoom out from the middle",
  layoutSaveHint: "Download the layout file",
  layoutSaveToFileHint: "Save the layout to its file",
  layoutSaveAsHint: "Save the layout to another file",
  // When files the layout names are not among those the browser lets the page read
  layoutFindFiles: (files) => `The layout needs ${files.join(", ")}: find them in the folder that holds them, or open them with the layout`,
  layoutFindFilesButton: "Find them\u2026",
  layoutDiscardChanges: "The layout has changes not saved. Drop them?",
  undoHint: "Take back the last change",
  redoHint: "Make the change undone again",
  exportPdf: "Export PDF",
  exportPdfHint: "Download the layout as a PDF",
  exportSvg: "Export SVG",
  exportSvgHint: "Download the layout as SVG: true size, pieces where they lie",
  exportDxf: "Export DXF",
  exportDxfHint: "Download the layout as DXF-AAMA, for pattern software",
  downloaded: (name) => `Downloaded ${name}`,
  // The Publish app's Zoom Area, as the desktop's
  zoomArea: "Zoom Area",
  zoomAreaHint: "Drag a box on the pages to zoom to it",
  zoomAreaStatus: "Zoom Area: drag a box to zoom to it, click to zoom in, Shift+click to zoom out",
  // A hint with the command's keys, as the desktop's
  withShortcut: (hint, keys) => `${hint} (${keys})`,
  // The Patterns tab, as the desktop's
  tabPatterns: "Patterns",
  patternsGroup: "Patterns in This Layout",
  addPattern: "Add pattern\u2026",
  removePattern: "Remove pattern",
  sourceSet: "Measurements",
  chooseSet: "Choose measurements\u2026",
  patternSet: "Use the pattern's own",
  sourceSize: "Size",
  noSet: "None",
  sourceAdded: (count) => `${String(count)} new copies in the tray`,
  // The Materials tab, as the desktop's; its name is the design app's tab's
  needMaterial: "Material",
  needSize: "Size",
  needCopies: "Pieces",
  needNeeded: "Needed",
  needNotes: "Notes",
  needNothing: "No pieces",
  needHow: "Every piece of the patterns is counted with its cut count, whatever is placed on the sheet. Each lies with its grainline along the material. A roll is cut folded in half lengthwise: pieces on a fold go on the fold, and a mirrored pair is cut from both layers at once. A sheet is cut single layer. Pieces are packed by their bounding boxes, 10 mm apart, so this is an estimate on the generous side. Sizes are set in the design app's Materials window.",
  // The Info tab, as the desktop's
  tabInfo: "Information Block",
  showTitleBlock: "Show",
  everyPage: "On every page",
  corner: "Corner",
  cornerBottomRight: "Bottom right",
  cornerBottomLeft: "Bottom left",
  cornerTopRight: "Top right",
  fieldPattern: "Pattern",
  fieldMeasurements: "Measurements",
  fieldLayout: "Layout name",
  fieldDate: "Date",
  fieldCutList: "Cut list",
  fieldMaterials: "Materials",
  fieldMaterialNeeded: "Material needed",
  // The Notes tab, as the desktop's
  tabNotes: "Notes",
  addNote: "Add note",
  chooseNote: "Click a note on the pages to change it.",
  sheetNote: "Sheet note",
  noteHelp: "Fields: {pattern.name} {measurements.name} {size} {date} {page} {pages} {cutlist} {materials} {materialneeded}",
  noteSize: "Text size (pt)",
  noteAlign: "Lines",
  noteAlignLeft: "Left",
  noteAlignCentre: "Centred",
  noteAlignRight: "Right",
  noteBox: "On a white box",
  noteFont: "Font",
  noteFontDefault: "Default (sans-serif)",
  noteBold: "Bold",
  noteItalic: "Italic",
  deleteNote: "Delete note",
  // The Output tab, as the desktop's
  tabOutput: "Output",
  outputGroup: "Output",
  outputTiled: "Tiled pages",
  outputLarge: "Large format",
  outputProjector: "Projector",
  outputMaterial: "Material sheet",
  rollWidth: "Roll width (mm)",
  materialWidth: "Material width (mm)",
  materialLength: "Material length (mm), 0 for a roll",
  allowTurns: "Allow quarter turns (no grain)",
  paperGroup: "Paper",
  paperCustom: "Custom",
  paperWidth: "Paper width (mm)",
  paperHeight: "Paper height (mm)",
  margin: "Margin (mm)",
  overlap: "Overlap (mm)",
  marks: "Alignment marks",
  marksDiamond: "Diamonds",
  marksNone: "None",
  marksHalfCircle: "Half circles",
  contentGroup: "Content",
  fill: "Piece fill",
  fillNone: "None",
  fillTint: "Light tint",
  fillHatch: "Hatching",
  outputProfile: "Output profile",
  outputProfileAll: "Everything",
  materialLimit: "Material",
  materialAll: "All materials",
  exportGroup: "Print and Export",
  // The Publish app's Print…, as the desktop's
  layoutPrintHint: "Print the layout at full size from the browser",
  layoutPrintAbout: "It prints at 100%, never scaled to fit: choose 100% or actual size in the print dialog, never fit to page. Measure the test square before you cut anything.",
  layoutPrintPages: (pages) => `${String(pages)} pages. Page 1 is the cover with the test square: print it first and measure the square, then pages 2 to ${String(pages)}, choosing them in the print dialog.`,
  layoutPrintOneSheet: "The one sheet, for a large format printer, a projector or a cutting machine.",
  // The Pieces tab, as the desktop's
  tabPieces: "Pieces",
  selectedPiece: "Selected Piece",
  turnPiece: "Turn 90\xB0",
  turnPieceHint: "Turn the selected piece a quarter turn",
  flipPiece: "Flip",
  flipPieceHint: "Turn the selected piece over",
  unplacePiece: "Back to tray",
  unplacePieceHint: "Take the selected piece off the pages, back to the tray",
  arrange: "Arrange",
  trayGroup: "Tray",
  trayHint: "Unplaced: drag onto the pages",
  trayEmpty: "Every piece is placed",
  trayNoPieces: "No pieces to place",
  cannotPlace: "This piece has a problem in the pattern, so it cannot be placed yet",
  placeNew: "Place new pieces",
  placeNewHint: "Place the pieces waiting in the tray, in rows below the others",
  placedNew: (count) => `Placed ${String(count)} copies`,
  packPieces: "Pack pieces",
  packPiecesHint: "Arrange every piece close together, for the fewest pages or the shortest length",
  packedPages: (count, pages) => `Packed ${String(count)} copies on ${String(pages)} pages`,
  packed: (count) => `Packed ${String(count)} copies`,
  packLeftOut: (summary, leftOut) => `${summary}; ${String(leftOut)} did not fit on the sheet and were set below it`,
  problemCount: (count) => `Problems: ${String(count)}`,
  problemCountBlocking: (count, blocking) => `Problems: ${String(count)}, ${String(blocking)} stop printing`,
  // The Measurements app, as Sloper.Measurements.MainForm
  measureApp: "OpenSloper Measurements",
  measureOpenHint: "Open a measurement set or size table (.slm)",
  measureExamplesHint: "Open an example measurement file from the user guide",
  measureExamplePerson: "One person (Sam)",
  measureExampleSizeTable: "Size table: women's 8 to 16",
  measureExampleSkirt: "Skirt block tutorial",
  measureExampleBodice: "Bodice block tutorial",
  measureSaveHint: "Download the measurement file",
  measureSaveToFileHint: "Save the measurement set to its file",
  measureSaveAsHint: "Save the measurement set to another file",
  measureFileChanged: (name) => `${name} changed on disk. Open it again or save your edits to a different file.`,
  measureSaveRefused: "Correct or dismiss the refused cell edits before saving.",
  measureFiles: "OpenSloper measurements",
  measureNotASet: (name) => `${name} is not a measurement file (.slm)`,
  measureOpened: (name) => `Opened ${name}`,
  measureOpenFailed: (name, reason) => `Could not open ${name}: ${reason}`,
  measureSetName: "Name",
  measureNotes: "Notes",
  measureShowIn: "Show in",
  measureColumnKey: "Key",
  measureColumnValue: "Value",
  measureColumnDescription: "Description",
  measureEmpty: "Open a measurement file (.slm) to see its measurements",
  measureAdd: "Add",
  measureAddHint: "Add a measurement at the end, with its key to type",
  measureDelete: "Delete",
  measureDeleteHint: "Delete the measurement chosen",
  measureUp: "Up",
  measureUpHint: "Move the measurement chosen up",
  measureDown: "Down",
  measureDownHint: "Move the measurement chosen down",
  measureDeleteQuestion: (key) => `Delete @${key}? Patterns using it will show it as missing.`,
  measureRenamed: (key, old) => `Renamed to @${key}. Patterns using @${old} will show it as missing`,
  measureDiscardChanges: "The measurement set has changes that are not saved. Drop them?",
  catalogueTitle: "Add From the Catalogue",
  catalogueGroup: "Group",
  catalogueAllGroups: "All groups",
  catalogueGroups: {
    heights: "Heights and lengths",
    circumferences: "Circumferences",
    widths: "Widths",
    arm: "Arm",
    leg: "Leg",
    crotch: "Crotch",
    head: "Head",
    hand: "Hand",
    foot: "Foot"
  },
  catalogueAdd: "Add to the file",
  catalogueAddHint: "Add the measurement chosen to the set, with its key and description",
  catalogueRange: (min, max, unit) => `Typically ${min} to ${max} ${unit}`,
  catalogueFailed: (reason) => `The measurement catalogue could not be read: ${reason}`,
  checkPattern: "Check Against Pattern\u2026",
  checkPatternHint: "Show what a pattern needs that the set does not have",
  stopCheck: "Stop Checking",
  stopCheckHint: "Close the pattern the set is being checked against",
  checkingPattern: (name) => `Checking against ${name}`,
  missingTitle: "Pattern Check",
  missingNone: (pattern) => `${pattern} has everything it needs here`,
  missingSome: (pattern) => `${pattern} needs these, which this file cannot give it:`,
  missingKey: (key) => `@${key}`,
  missingSizes: (key, sizes) => `@${key}: no value for size ${sizes.join(", ")}`,
  missingFix: "Add or go to it",
  missingFixHint: "Add the measurement chosen, or go to its empty value",
  measureAddSize: "Add size\u2026",
  measureAddSizeHint: "Add a size at the end of the table",
  measureRenameSize: "Rename size\u2026",
  measureRenameSizeHint: "Rename the size whose column the chosen cell is in",
  measureDeleteSize: "Delete size",
  measureDeleteSizeHint: "Delete the size whose column the chosen cell is in, with its values",
  measureSizeLeft: "Size left",
  measureSizeLeftHint: "Move the size whose column the chosen cell is in left",
  measureSizeRight: "Size right",
  measureSizeRightHint: "Move the size whose column the chosen cell is in right",
  measureSizePrompt: "Size name",
  measureRenameSizePrompt: (size) => `Rename size ${size}`,
  measureDeleteSizeQuestion: (size) => `Delete size ${size} and its values?`,
  // Import… and Export…, as the desktop's
  seamlyImport: "Import\u2026",
  seamlyImportHint: "Open a Seamly2D or Valentina measurement file (.smis, .smms, .vit, .vst) as a new set",
  seamlyNotAFile: (name) => `${name} is not a Seamly2D or Valentina measurement file`,
  seamlyImported: (name) => `Imported ${name}`,
  seamlyImportCounts: (count, translated, kept, corrected) => `${String(count)} measurements read: ${String(translated)} translated, ${String(kept)} kept, ${String(corrected)} corrected.`,
  seamlyImportNotes: "Notes:",
  seamlyImportCorrected: "Had to change:",
  seamlyImportKept: "Kept as custom keys:",
  seamlyImportTranslated: "Renamed to our keys:",
  seamlyExportMenu: "Export\u2026",
  seamlyExportHint: "Download the set as a Seamly2D or Valentina measurement file",
  seamlyExportTitle: "Export",
  seamlyExportAbout: "Download the set as a file Seamly2D and Valentina open.",
  seamlyExport: "Export",
  seamlyCancel: "Cancel",
  seamlyClose: "Close",
  seamlyKind: (kind, size) => ({
    smms: "Seamly2D multi-size (.smms)",
    vst: "Valentina multi-size (.vst)",
    smis: size === void 0 ? "Seamly2D individual (.smis)" : `Seamly2D individual, size ${size} (.smis)`,
    vit: size === void 0 ? "Valentina individual (.vit)" : `Valentina individual, size ${size} (.vit)`
  })[kind] ?? kind,
  seamlyExportFailed: (name, reason) => `Could not export ${name}: ${reason}`,
  seamlyExported: (name) => `Exported ${name}`
};

// src/ui/offline.ts
async function keepOffline(toolbar2, flush, failed) {
  if (!("serviceWorker" in navigator)) {
    return;
  }
  const container = navigator.serviceWorker;
  const registration = await container.register("sw.js");
  const update = document.createElement("button");
  update.id = "update";
  update.type = "button";
  update.textContent = STRINGS.update;
  update.title = STRINGS.updateHint;
  update.hidden = true;
  toolbar2.append(update);
  let reloading = false;
  let waiting;
  update.addEventListener("click", () => {
    const next = waiting;
    if (next === void 0) {
      return;
    }
    reloading = true;
    flush().then(() => {
      next.postMessage("skipWaiting");
      return void 0;
    }).catch(failed);
  });
  const offer = (worker) => {
    waiting = worker;
    update.hidden = false;
  };
  const offerWhenInstalled = (worker) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "installed" && container.controller !== null) {
        offer(worker);
      }
    });
  };
  if (registration.waiting !== null && container.controller !== null) {
    offer(registration.waiting);
  }
  if (registration.installing !== null) {
    offerWhenInstalled(registration.installing);
  }
  registration.addEventListener("updatefound", () => {
    if (registration.installing !== null) {
      offerWhenInstalled(registration.installing);
    }
  });
  const controlled = () => {
    document.body.dataset.offline = String(container.controller !== null);
  };
  controlled();
  container.addEventListener("controllerchange", () => {
    controlled();
    if (reloading) {
      window.location.reload();
    }
  });
}

// src/ui/featuresPanel.ts
var FIELD_KINDS = ["text", "choice", "check", "combo"];
var CHECKED = "1";
var UNCHECKED = "0";
var FIRST_FEATURE = "zip";
function isFieldKind(name) {
  return FIELD_KINDS.includes(name);
}
function parseForm(answer) {
  return {
    features: recordsField(answer, "features").map((feature) => ({
      name: stringField(feature, "name") ?? "",
      caption: stringField(feature, "caption") ?? ""
    })),
    header: stringField(answer, "header") ?? "",
    note: stringField(answer, "note") ?? "",
    canApply: booleanField(answer, "canApply") ?? false,
    values: recordsField(answer, "values").map((value) => ({
      id: stringField(value, "id") ?? "",
      text: stringField(value, "text") ?? ""
    })),
    fields: recordsField(answer, "fields").map((field) => {
      const kind = stringField(field, "kind") ?? "";
      return {
        id: stringField(field, "id") ?? "",
        kind: isFieldKind(kind) ? kind : "text",
        caption: stringField(field, "caption") ?? "",
        text: stringField(field, "text") ?? "",
        choices: stringsField(field, "choices") ?? [],
        enabled: booleanField(field, "enabled") ?? true
      };
    })
  };
}
var FeaturesPanel = class {
  element;
  document;
  events;
  kinds;
  header;
  fieldsArea;
  applyButton;
  note;
  loads;
  feature = FIRST_FEATURE;
  // Each feature's values so far, kept while another is shown
  values = /* @__PURE__ */ new Map();
  // The pattern they were started for
  generation = -1;
  selection = [];
  shown = false;
  stale = true;
  layout = "";
  controls = [];
  listener = (_document, changes) => {
    if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements")) {
      this.reload();
    }
  };
  constructor(document2, events) {
    this.document = document2;
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.element = make("div");
    this.element.className = "features";
    this.kinds = make("select");
    this.kinds.className = "feature-kinds";
    this.kinds.size = 5;
    this.kinds.setAttribute("aria-label", STRINGS.tabFeatures);
    this.kinds.addEventListener("change", () => {
      this.feature = this.kinds.value;
      this.reload();
    });
    this.header = make("div");
    this.header.className = "feature-header";
    this.fieldsArea = make("div");
    this.fieldsArea.className = "feature-fields";
    this.applyButton = make("button");
    this.applyButton.type = "button";
    this.applyButton.className = "feature-apply";
    this.applyButton.textContent = STRINGS.featuresApply;
    this.applyButton.addEventListener("click", () => {
      this.apply();
    });
    this.note = make("p");
    this.note.className = "feature-note";
    this.element.append(this.kinds, this.header, this.fieldsArea, this.applyButton, this.note);
    this.loads = new LatestOnly(
      async (change) => this.load(change),
      (error) => {
        events.failed(error);
      }
    );
    document2.addListener(this.listener);
  }
  setShown(shown) {
    this.shown = shown;
    if (shown && this.stale) {
      this.reload();
    }
  }
  // A zip goes along one selected edge, a dart into one, to a selected point
  // if there is one, and a hem or a facing along all
  showSelection(ids) {
    this.selection = [...ids];
    this.reload();
  }
  dispose() {
    this.document.removeListener(this.listener);
    this.element.remove();
  }
  reload(change) {
    if (!this.shown) {
      this.stale = true;
      return;
    }
    this.stale = false;
    this.loads.push(change);
  }
  async load(change) {
    if (this.generation !== this.document.state.generation) {
      this.values.clear();
      this.generation = this.document.state.generation;
    }
    const feature = this.feature;
    const params = { feature, selection: this.selection };
    const values = this.values.get(feature);
    if (values !== void 0) {
      params.values = values;
    }
    if (change !== void 0) {
      params.changed = change.changed;
      params.previous = change.previous;
    }
    const form = parseForm(await this.document.read("editor_features", params));
    if (feature !== this.feature) {
      return;
    }
    this.values.set(feature, form.values);
    this.show(form);
  }
  show(form) {
    if (this.kinds.options.length === 0) {
      for (const each of form.features) {
        this.kinds.add(new Option(each.caption, each.name));
      }
      this.kinds.value = this.feature;
    }
    this.header.textContent = form.header;
    this.note.textContent = form.note;
    this.applyButton.disabled = !form.canApply;
    const layout = JSON.stringify([this.feature, form.fields.map((field) => [field.id, field.kind])]);
    if (layout !== this.layout) {
      this.layout = layout;
      this.build(form.fields);
    }
    for (const [index, control] of this.controls.entries()) {
      const field = form.fields[index];
      if (field !== void 0) {
        this.fill(control, field);
      }
    }
  }
  build(fields) {
    const make = window.document.createElement.bind(window.document);
    this.controls = [];
    this.fieldsArea.replaceChildren();
    for (const field of fields) {
      const row = make("div");
      row.className = "feature-field";
      row.dataset.field = field.id;
      const controlId = `feature-${field.id}`;
      let caption;
      let control;
      let list;
      if (field.kind === "choice") {
        control = make("select");
      } else {
        control = make("input");
        control.type = field.kind === "check" ? "checkbox" : "text";
        control.autocomplete = "off";
        control.spellcheck = false;
      }
      control.id = controlId;
      if (field.kind === "check") {
        caption = make("label");
        caption.className = "feature-check";
        caption.append(control, "");
        row.append(caption);
      } else {
        if (field.caption !== "") {
          caption = make("label");
          caption.htmlFor = controlId;
          row.append(caption);
        }
        row.append(control);
      }
      if (field.kind === "combo" && control instanceof HTMLInputElement) {
        list = make("datalist");
        list.id = `${controlId}-choices`;
        control.setAttribute("list", list.id);
        row.append(list);
      }
      const item = { id: field.id, kind: field.kind, caption, control, list };
      this.listen(item);
      this.controls.push(item);
      this.fieldsArea.append(row);
    }
  }
  // Typing keeps the value; a choice, a box, or leaving a typed field asks the engine again
  listen(item) {
    const { control } = item;
    if (control instanceof HTMLInputElement && item.kind !== "check") {
      control.addEventListener("input", () => {
        this.setValue(item.id, control.value);
      });
    }
    control.addEventListener("change", () => {
      const previous = this.valueOf(item.id);
      this.setValue(item.id, this.controlValue(item));
      this.reload({ changed: item.id, previous });
    });
  }
  controlValue(item) {
    const { control } = item;
    if (control instanceof HTMLInputElement && item.kind === "check") {
      return control.checked ? CHECKED : UNCHECKED;
    }
    return control.value;
  }
  fill(item, field) {
    const { control } = item;
    if (item.caption !== void 0) {
      const text = item.caption.lastChild;
      if (item.kind === "check" && text !== null) {
        text.textContent = field.caption;
      } else if (item.kind !== "check") {
        item.caption.textContent = field.caption;
      }
      item.caption.classList.toggle("disabled", !field.enabled);
    }
    control.disabled = !field.enabled;
    if (control instanceof HTMLSelectElement) {
      const choices = [...control.options].map((option) => option.text);
      if (JSON.stringify(choices) !== JSON.stringify(field.choices)) {
        control.replaceChildren(...field.choices.map((choice, index) => new Option(choice, String(index))));
      }
      control.value = field.text;
      if (control.selectedIndex < 0 && control.options.length > 0) {
        control.selectedIndex = 0;
      }
    } else if (item.kind === "check") {
      control.checked = field.text === CHECKED;
    } else if (window.document.activeElement !== control) {
      control.value = field.text;
    }
    if (item.list !== void 0) {
      item.list.replaceChildren(...field.choices.map((choice) => new Option(choice)));
    }
  }
  valueOf(id) {
    return this.values.get(this.feature)?.find((value) => value.id === id)?.text ?? "";
  }
  setValue(id, text) {
    const values = this.values.get(this.feature) ?? [];
    const found = values.find((value) => value.id === id);
    if (found === void 0) {
      values.push({ id, text });
    } else {
      found.text = text;
    }
    this.values.set(this.feature, values);
  }
  apply() {
    const feature = this.feature;
    this.document.call("editor_feature_apply", {
      feature,
      selection: this.selection,
      values: this.values.get(feature) ?? []
    }).then((answer) => {
      this.events.message(stringField(answer, "message") ?? "");
      return void 0;
    }).catch((error) => {
      this.events.failed(error);
    });
  }
};

// src/ui/garmentPanel.ts
var SVG_NS = "http://www.w3.org/2000/svg";
var FIT_MARGIN2 = 16;
var DRAG_THRESHOLD2 = 4;
var MARK_COLOR = "rgb(30, 120, 220)";
var MARK_WIDTH = 3;
var SEAM_MARK_COLOR = "rgb(240, 120, 20)";
var SEAM_MARK_WIDTH = 4;
var HOVER_TINT = "rgba(255, 255, 255, 0.16)";
var PNG_MIN_WIDTH = 16;
var PNG_MAX_WIDTH = 4096;
var PNG_DEFAULT_WIDTH = 1200;
var UNNAMED = "garment";
function parsePieces(answer) {
  return recordsField(answer, "pieces").map((piece) => ({
    id: String(piece.id),
    name: stringField(piece, "name") ?? "",
    outline: numbersField(piece, "outline") ?? []
  }));
}
function parseBounds(answer) {
  const bounds = answer.bounds;
  if (!isRecord(bounds)) {
    return void 0;
  }
  const value = (name) => typeof bounds[name] === "number" ? bounds[name] : 0;
  return { minX: value("left"), minY: value("top"), maxX: value("right"), maxY: value("bottom") };
}
function pointsText(flat) {
  const pairs = [];
  for (let index = 0; index + 1 < flat.length; index += 2) {
    pairs.push(`${String(flat[index])},${String(flat[index + 1])}`);
  }
  return pairs.join(" ");
}
function svgElement(name) {
  return document.createElementNS(SVG_NS, name);
}
var GarmentPanel = class {
  element;
  document;
  events;
  materialSelect;
  followBox;
  drawing;
  root;
  notes;
  exportDialog;
  loads;
  markLoads;
  view = new ViewTransform();
  shown = false;
  stale = true;
  // The material shown, by name, '' for all; undefined until the first is chosen
  material;
  generation = -1;
  svgText = "";
  svg;
  marksGroup;
  pieces = [];
  bounds;
  // Fitted to the tab until the user zooms or pans
  fitted = true;
  selection = [];
  markedPieces = [];
  markedLines = [];
  hoverId = "";
  pressAt;
  panning = false;
  // The canvas's view and size, for Follow canvas
  canvasView;
  canvasWidth = 0;
  canvasHeight = 0;
  listener = (_document, changes) => {
    if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements") || changes.has("view")) {
      this.reload();
    }
  };
  constructor(document2, events) {
    this.document = document2;
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.element = make("div");
    this.element.className = "garment";
    const toolbar2 = make("div");
    toolbar2.className = "garment-toolbar";
    this.materialSelect = make("select");
    this.materialSelect.title = STRINGS.garmentMaterialHint;
    this.materialSelect.addEventListener("change", () => {
      this.material = this.materialSelect.value;
      this.fitted = true;
      this.reload();
    });
    const follow = make("label");
    follow.title = STRINGS.garmentFollowHint;
    this.followBox = make("input");
    this.followBox.type = "checkbox";
    this.followBox.addEventListener("change", () => {
      if (!this.followBox.checked) {
        this.fitted = true;
      }
      this.applyView();
    });
    follow.append(this.followBox, ` ${STRINGS.garmentFollow}`);
    const exportButton = make("button");
    exportButton.type = "button";
    exportButton.textContent = STRINGS.garmentExport;
    exportButton.title = STRINGS.garmentExportHint;
    exportButton.addEventListener("click", () => {
      this.exportDialog.open();
    });
    toolbar2.append(this.materialSelect, follow, exportButton);
    this.drawing = make("div");
    this.drawing.className = "garment-drawing";
    this.root = this.drawing.attachShadow({ mode: "open" });
    this.notes = make("div");
    this.notes.className = "garment-notes";
    this.element.append(toolbar2, this.drawing, this.notes);
    this.exportDialog = new GarmentExportDialog({
      exportSVG: () => {
        this.exportSVG();
      },
      exportPNG: async (width) => this.exportPNG(width),
      failed: (error) => {
        events.failed(error);
      }
    });
    this.drawing.addEventListener("pointerdown", this.pointerDown);
    this.drawing.addEventListener("pointermove", this.pointerMove);
    this.drawing.addEventListener("pointerup", this.pointerUp);
    this.drawing.addEventListener("pointerleave", () => {
      if (this.pressAt === void 0) {
        this.setHover("");
      }
    });
    this.drawing.addEventListener("dblclick", () => {
      this.fitted = true;
      this.applyView();
    });
    this.drawing.addEventListener("wheel", this.wheel, { passive: false });
    new ResizeObserver(() => {
      this.applyView();
    }).observe(this.drawing);
    const failed = (error) => {
      events.failed(error);
    };
    this.loads = new LatestOnly(async () => this.load(), failed);
    this.markLoads = new LatestOnly(async () => this.loadMarks(), failed);
    document2.addListener(this.listener);
  }
  setShown(shown) {
    this.shown = shown;
    if (!shown) {
      this.setHover("");
    } else if (this.stale) {
      this.reload();
    }
  }
  dispose() {
    this.document.removeListener(this.listener);
    this.exportDialog.dispose();
    this.element.remove();
  }
  // The canvas's selection: selected pieces are outlined, and a selected seam
  // is marked on both its sides
  showSelection(ids) {
    this.selection = [...ids];
    if (this.shown && !this.stale) {
      this.markLoads.push(0);
    }
  }
  // The canvas's zoom and pan, for Follow canvas
  showCanvasView(view, width, height) {
    this.canvasView = view;
    this.canvasWidth = width;
    this.canvasHeight = height;
    if (this.followBox.checked && this.shown) {
      this.applyView();
    }
  }
  reload() {
    if (!this.shown) {
      this.stale = true;
      return;
    }
    this.stale = false;
    this.loads.push(0);
  }
  async load() {
    if (this.generation !== this.document.state.generation) {
      this.generation = this.document.state.generation;
      this.material = void 0;
      this.fitted = true;
    }
    let answer = await this.document.read("editor_garment", { material: this.material ?? "" });
    const materials = stringsField(answer, "materials") ?? [];
    if (this.material === void 0) {
      this.material = materials[0] ?? "";
      if (this.material !== "") {
        answer = await this.document.read("editor_garment", { material: this.material });
      }
    }
    this.material = stringField(answer, "material") ?? "";
    this.showMaterials(materials);
    this.svgText = stringField(answer, "svg") ?? "";
    this.pieces = parsePieces(answer);
    this.bounds = parseBounds(answer);
    this.showDrawing();
    this.showNotes(stringsField(answer, "notes") ?? [], materials.length > 0 && this.material !== "");
    await this.loadMarks();
  }
  async loadMarks() {
    const answer = await this.document.read("editor_garment_marks", {
      selection: this.selection.filter((id) => /^\d+$/.test(id)).map(Number),
      material: this.material ?? ""
    });
    this.markedPieces = (numbersField(answer, "pieces") ?? []).map(String);
    this.markedLines = Array.isArray(answer.lines) ? answer.lines.filter(Array.isArray).map((line) => line.filter((value) => typeof value === "number")) : [];
    this.drawMarks();
  }
  showMaterials(materials) {
    const make = window.document.createElement.bind(window.document);
    const all = make("option");
    all.value = "";
    all.textContent = STRINGS.garmentAllMaterials;
    const options = [all];
    for (const name of materials) {
      const option = make("option");
      option.value = name;
      option.textContent = name;
      options.push(option);
    }
    this.materialSelect.replaceChildren(...options);
    this.materialSelect.value = this.material ?? "";
  }
  showNotes(notes, oneMaterial) {
    const lines = [...notes];
    if (this.pieces.length === 0) {
      lines.unshift(oneMaterial ? STRINGS.garmentNoPiecesOfMaterial : STRINGS.garmentNoPieces);
    }
    this.notes.textContent = lines.join("\n");
    this.notes.hidden = lines.length === 0;
  }
  // The engine's drawing, its size taken from the view box, with groups over
  // it for the marks and for finding the piece under the pointer
  showDrawing() {
    const parsed = new DOMParser().parseFromString(this.svgText, "image/svg+xml").documentElement;
    if (!(parsed instanceof SVGSVGElement)) {
      this.root.replaceChildren();
      this.svg = void 0;
      return;
    }
    const svg = window.document.importNode(parsed, true);
    svg.removeAttribute("width");
    svg.removeAttribute("height");
    svg.setAttribute("preserveAspectRatio", "none");
    const marks = svgElement("g");
    marks.setAttribute("pointer-events", "none");
    const hits = svgElement("g");
    for (const piece of this.pieces) {
      const shape = svgElement("polygon");
      shape.setAttribute("points", pointsText(piece.outline));
      shape.setAttribute("fill", "transparent");
      shape.dataset.id = piece.id;
      hits.append(shape);
    }
    svg.append(marks, hits);
    const style = window.document.createElement("style");
    style.textContent = "svg { display: block; width: 100%; height: 100%; }";
    this.root.replaceChildren(style, svg);
    this.svg = svg;
    this.marksGroup = marks;
    if (!this.pieces.some((piece) => piece.id === this.hoverId)) {
      this.setHover("");
    }
    this.applyView();
    this.drawMarks();
  }
  drawMarks() {
    const group = this.marksGroup;
    if (group === void 0) {
      return;
    }
    const shapes = [];
    const hovered = this.pieces.find((piece) => piece.id === this.hoverId);
    if (hovered !== void 0) {
      const tint = svgElement("polygon");
      tint.setAttribute("points", pointsText(hovered.outline));
      tint.setAttribute("fill", HOVER_TINT);
      shapes.push(tint);
    }
    for (const line of this.markedLines) {
      const mark = svgElement("polyline");
      mark.setAttribute("points", pointsText(line));
      this.stroke(mark, SEAM_MARK_COLOR, SEAM_MARK_WIDTH);
      shapes.push(mark);
    }
    for (const piece of this.pieces) {
      if (this.markedPieces.includes(piece.id)) {
        const outline = svgElement("polygon");
        outline.setAttribute("points", pointsText(piece.outline));
        this.stroke(outline, MARK_COLOR, MARK_WIDTH);
        shapes.push(outline);
      }
    }
    group.replaceChildren(...shapes);
  }
  stroke(shape, color, width) {
    shape.setAttribute("fill", "none");
    shape.setAttribute("stroke", color);
    shape.setAttribute("stroke-width", String(width));
    shape.setAttribute("stroke-linejoin", "round");
    shape.setAttribute("vector-effect", "non-scaling-stroke");
  }
  // The view box from the view: fitted, the canvas's, or as zoomed and panned
  applyView() {
    const width = this.drawing.clientWidth;
    const height = this.drawing.clientHeight;
    if (this.svg === void 0 || width <= 0 || height <= 0) {
      return;
    }
    const canvas = this.canvasView;
    if (this.followBox.checked && canvas !== void 0) {
      this.view.scale = canvas.scale;
      this.view.centreOn(canvas.toModel({ x: this.canvasWidth / 2, y: this.canvasHeight / 2 }), width, height);
    } else if (this.fitted && this.bounds !== void 0) {
      this.view.fit(this.bounds, width, height, FIT_MARGIN2);
    }
    const corner = this.view.toModel({ x: 0, y: 0 });
    this.svg.setAttribute(
      "viewBox",
      `${String(corner.x)} ${String(corner.y)} ${String(width / this.view.scale)} ${String(height / this.view.scale)}`
    );
  }
  at(event) {
    const box = this.drawing.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }
  pieceAt(event) {
    const found = this.root.elementFromPoint(event.clientX, event.clientY);
    return found instanceof SVGElement ? found.dataset.id ?? "" : "";
  }
  setHover(id) {
    if (id === this.hoverId) {
      return;
    }
    this.hoverId = id;
    const piece = this.pieces.find((each) => each.id === id);
    this.drawing.title = piece?.name ?? "";
    this.drawMarks();
    this.events.hoverPiece(id);
  }
  pointerDown = (event) => {
    if (event.button !== 0) {
      return;
    }
    this.pressAt = this.at(event);
    this.panning = false;
    this.drawing.setPointerCapture(event.pointerId);
  };
  pointerMove = (event) => {
    const at = this.at(event);
    const pressAt = this.pressAt;
    if (pressAt !== void 0 && !this.followBox.checked) {
      if (this.panning || Math.abs(at.x - pressAt.x) > DRAG_THRESHOLD2 || Math.abs(at.y - pressAt.y) > DRAG_THRESHOLD2) {
        this.panning = true;
        this.fitted = false;
        this.view.pan(at.x - pressAt.x, at.y - pressAt.y);
        this.pressAt = at;
        this.applyView();
        return;
      }
    }
    if (pressAt === void 0) {
      this.setHover(this.pieceAt(event));
    }
  };
  pointerUp = (event) => {
    if (this.pressAt === void 0) {
      return;
    }
    this.pressAt = void 0;
    this.drawing.releasePointerCapture(event.pointerId);
    const id = this.pieceAt(event);
    if (!this.panning && id !== "") {
      this.events.selectPiece(id);
    }
    this.panning = false;
    this.setHover(id);
  };
  wheel = (event) => {
    event.preventDefault();
    if (this.followBox.checked) {
      return;
    }
    this.fitted = false;
    this.view.zoomAt(event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, this.at(event));
    this.applyView();
  };
  fileName(extension) {
    const name = this.document.fileName.replace(/\.[^.]*$/, "");
    return `${name === "" ? UNNAMED : `${name}-${UNNAMED}`}.${extension}`;
  }
  exportSVG() {
    const name = this.fileName("svg");
    downloadText(name, this.svgText, "image/svg+xml");
    this.events.message(STRINGS.garmentExported(name));
  }
  // The drawing rasterised by the browser at the width asked for, as high as
  // the drawing needs, on white as it is drawn
  async exportPNG(width) {
    const viewBox = (new DOMParser().parseFromString(this.svgText, "image/svg+xml").documentElement.getAttribute("viewBox") ?? "").split(/\s+/).map(Number);
    const drawnWidth = viewBox[2] ?? 1;
    const drawnHeight = viewBox[3] ?? 1;
    const height = Math.max(1, Math.round(width * drawnHeight / Math.max(drawnWidth, 1)));
    const url = URL.createObjectURL(new Blob([this.svgText], { type: "image/svg+xml" }));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = window.document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (context === null) {
        throw new Error(STRINGS.garmentPNGFailed);
      }
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(image, 0, 0, width, height);
      const blob = await new Promise((resolve) => {
        canvas.toBlob(resolve, "image/png");
      });
      if (blob === null) {
        throw new Error(STRINGS.garmentPNGFailed);
      }
      const name = this.fileName("png");
      downloadBlob(name, blob);
      this.events.message(STRINGS.garmentExported(name));
    } finally {
      URL.revokeObjectURL(url);
    }
  }
};
var GarmentExportDialog = class {
  dialog;
  pngChoice;
  widthInput;
  reason;
  constructor(events) {
    const make = window.document.createElement.bind(window.document);
    this.dialog = make("dialog");
    this.dialog.className = "garment-export";
    const title = make("h2");
    title.textContent = STRINGS.garmentExportTitle;
    const choice = (caption, checked) => {
      const label = make("label");
      const input = make("input");
      input.type = "radio";
      input.name = "garment-format";
      input.checked = checked;
      input.addEventListener("change", () => {
        this.widthInput.disabled = !this.pngChoice.checked;
      });
      label.append(input, ` ${caption}`);
      return [label, input];
    };
    const [svgLabel] = choice(STRINGS.garmentExportSVG, true);
    const [pngLabel, pngChoice] = choice(STRINGS.garmentExportPNG, false);
    this.pngChoice = pngChoice;
    const widthLabel = make("label");
    widthLabel.className = "garment-export-width";
    this.widthInput = make("input");
    this.widthInput.type = "number";
    this.widthInput.min = String(PNG_MIN_WIDTH);
    this.widthInput.max = String(PNG_MAX_WIDTH);
    this.widthInput.value = String(PNG_DEFAULT_WIDTH);
    this.widthInput.disabled = true;
    widthLabel.append(STRINGS.garmentPNGWidth, " ", this.widthInput);
    this.reason = make("div");
    this.reason.className = "garment-export-reason";
    const buttons = make("div");
    buttons.className = "garment-export-buttons";
    const exportButton = make("button");
    exportButton.type = "button";
    exportButton.className = "default";
    exportButton.textContent = STRINGS.garmentExportButton;
    exportButton.addEventListener("click", () => {
      if (!this.pngChoice.checked) {
        this.dialog.close();
        events.exportSVG();
        return;
      }
      const width = Number(this.widthInput.value);
      if (!Number.isInteger(width) || width < PNG_MIN_WIDTH || width > PNG_MAX_WIDTH) {
        this.reason.textContent = STRINGS.garmentPNGWidthRange(PNG_MIN_WIDTH, PNG_MAX_WIDTH);
        return;
      }
      this.dialog.close();
      events.exportPNG(width).catch((error) => {
        events.failed(error);
      });
    });
    const cancel = make("button");
    cancel.type = "button";
    cancel.textContent = STRINGS.garmentExportCancel;
    cancel.addEventListener("click", () => {
      this.dialog.close();
    });
    buttons.append(exportButton, cancel);
    this.dialog.append(title, svgLabel, pngLabel, widthLabel, this.reason, buttons);
    window.document.body.append(this.dialog);
  }
  open() {
    this.reason.textContent = "";
    this.dialog.showModal();
  }
  dispose() {
    this.dialog.remove();
  }
};

// src/ui/problemsPanel.ts
function rowKey(problem) {
  return `${problem.key} ${problem.text}`;
}
var ProblemsPanel = class {
  element;
  events;
  empty;
  list;
  problems = [];
  chosenKey = "";
  hovered = -1;
  constructor(events) {
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.element = make("div");
    this.element.className = "problems";
    this.empty = make("div");
    this.empty.className = "problems-none";
    this.empty.textContent = STRINGS.problemsNone;
    this.list = make("ul");
    this.list.className = "problems-list";
    this.list.setAttribute("role", "listbox");
    this.list.tabIndex = 0;
    this.element.append(this.empty, this.list);
    this.list.addEventListener("click", (event) => {
      const index = this.indexAt(event);
      if (index >= 0) {
        this.choose(index);
      }
    });
    this.list.addEventListener("dblclick", (event) => {
      const problem = this.problems[this.indexAt(event)];
      if (problem !== void 0) {
        events.zoom(problem.key);
      }
    });
    this.list.addEventListener("mousemove", (event) => {
      this.setHovered(this.indexAt(event));
    });
    this.list.addEventListener("mouseleave", () => {
      this.setHovered(-1);
    });
    this.list.addEventListener("keydown", (event) => {
      this.key(event);
    });
    this.show();
  }
  // The app fills it on every change, shown or not, so there is nothing to catch up on
  setShown(shown) {
    if (!shown) {
      this.setHovered(-1);
    }
  }
  dispose() {
    this.element.remove();
  }
  get count() {
    return this.problems.length;
  }
  // Lists these, keeping the chosen one chosen if it is still listed
  setProblems(problems) {
    this.problems = problems;
    this.hovered = -1;
    this.show();
  }
  show() {
    const make = window.document.createElement.bind(window.document);
    const rows = this.problems.map((problem, index) => {
      const row = make("li");
      row.setAttribute("role", "option");
      row.dataset.index = String(index);
      row.textContent = problem.text;
      row.classList.toggle("blocking", problem.blocking);
      const chosen = rowKey(problem) === this.chosenKey;
      row.classList.toggle("chosen", chosen);
      row.setAttribute("aria-selected", String(chosen));
      return row;
    });
    this.list.replaceChildren(...rows);
    this.empty.hidden = this.problems.length > 0;
    this.list.hidden = this.problems.length === 0;
  }
  indexAt(event) {
    const row = event.target instanceof Element ? event.target.closest("li") : null;
    return row === null ? -1 : Number(row.dataset.index ?? -1);
  }
  choose(index) {
    const problem = this.problems[index];
    if (problem === void 0) {
      return;
    }
    this.chosenKey = rowKey(problem);
    for (const row of this.list.children) {
      const chosen = row instanceof HTMLElement && row.dataset.index === String(index);
      row.classList.toggle("chosen", chosen);
      row.setAttribute("aria-selected", String(chosen));
      if (chosen) {
        row.scrollIntoView({ block: "nearest" });
      }
    }
    this.events.choose(problem.key);
  }
  setHovered(index) {
    if (index === this.hovered) {
      return;
    }
    this.hovered = index;
    this.events.hover(this.problems[index]?.key ?? "");
  }
  // Up and Down choose the next problem, as clicking it does
  key(event) {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0 || this.problems.length === 0) {
      return;
    }
    event.preventDefault();
    const current = this.problems.findIndex((problem) => rowKey(problem) === this.chosenKey);
    const next = current < 0 ? step > 0 ? 0 : this.problems.length - 1 : current + step;
    if (next >= 0 && next < this.problems.length) {
      this.choose(next);
    }
  }
};

// src/ui/materialGrid.ts
var HATCH_GAP = 6;
function parseChoices(answer, name) {
  return recordsField(answer, name).map((choice) => ({
    name: stringField(choice, "name") ?? "",
    caption: stringField(choice, "caption") ?? ""
  }));
}
function parseMaterials(answer) {
  return {
    rows: recordsField(answer, "rows").map((row) => ({
      name: stringField(row, "name") ?? "",
      color: stringField(row, "color") ?? "#000000",
      fill: stringField(row, "fill") ?? "tint",
      fillCaption: stringField(row, "fillCaption") ?? "",
      allowance: stringField(row, "allowance") ?? "",
      size: stringField(row, "size") ?? "",
      hatchAngle: numberField(row, "hatchAngle") ?? 0
    })),
    cutList: stringField(answer, "cutList") ?? "",
    unit: stringField(answer, "unit") ?? "",
    fills: parseChoices(answer, "fills"),
    fabrics: parseChoices(answer, "fabrics")
  };
}
function paintSwatch(swatch, color, fill, hatchAngle) {
  swatch.style.background = fill === "hatch" ? `repeating-linear-gradient(${String(-hatchAngle)}deg, ${color} 0 1.5px, #fff 1.5px ${String(HATCH_GAP)}px)` : color;
}
var MaterialGrid = class {
  element;
  body;
  events;
  chosen = -1;
  count = 0;
  constructor(events) {
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.element = make("div");
    this.element.className = "material-grid";
    this.element.tabIndex = 0;
    const table = make("table");
    const head = table.createTHead().insertRow();
    for (const caption of [
      STRINGS.materialColour,
      STRINGS.materialName,
      STRINGS.materialFill,
      STRINGS.materialAllowance,
      STRINGS.materialSize
    ]) {
      const cell = make("th");
      cell.textContent = caption;
      head.append(cell);
    }
    this.body = table.createTBody();
    this.body.addEventListener("mousedown", (event) => {
      const index = this.rowAt(event.target);
      if (index !== void 0) {
        this.choose(index);
      }
    });
    this.body.addEventListener("dblclick", (event) => {
      const index = this.rowAt(event.target);
      if (index !== void 0) {
        this.events.activate(index);
      }
    });
    this.element.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        this.choose(Math.max(0, Math.min(this.count - 1, this.chosen + (event.key === "ArrowDown" ? 1 : -1))));
        event.preventDefault();
      } else if (event.key === "Enter" && this.chosen >= 0) {
        this.events.activate(this.chosen);
        event.preventDefault();
      }
    });
    this.element.append(table);
  }
  get index() {
    return this.chosen;
  }
  // The rows again, keeping the one chosen where it still is
  show(rows) {
    const make = window.document.createElement.bind(window.document);
    this.count = rows.length;
    this.body.replaceChildren(
      ...rows.map((row, index) => {
        const line = make("tr");
        line.dataset.index = String(index);
        line.dataset.name = row.name;
        const swatchCell = make("td");
        const swatch = make("span");
        swatch.className = "material-swatch";
        paintSwatch(swatch, row.color, row.fill, row.hatchAngle);
        swatchCell.append(swatch);
        line.append(swatchCell);
        for (const text of [row.name, row.fillCaption, row.allowance, row.size]) {
          const cell = make("td");
          cell.textContent = text;
          line.append(cell);
        }
        return line;
      })
    );
    this.paintChosen(Math.min(this.chosen, rows.length - 1));
  }
  // Chooses the row as the user would, telling the events
  choose(index) {
    if (index === this.chosen) {
      return;
    }
    this.paintChosen(index);
    this.events.select(index);
  }
  // Marks the row without telling the events, as when the list is refilled
  paintChosen(index) {
    this.chosen = index;
    for (const [at, line] of [...this.body.rows].entries()) {
      line.classList.toggle("selected", at === index);
    }
    this.body.rows[index]?.scrollIntoView({ block: "nearest" });
  }
  rowAt(target) {
    const line = target instanceof Element ? target.closest("tr") : null;
    return line === null ? void 0 : Number(line.dataset.index);
  }
};

// src/ui/materialDialog.ts
var TRUE_TEXT = "true";
var FALSE_TEXT = "false";
var MaterialsDialog = class {
  document;
  events;
  dialog;
  grid;
  fields;
  typed = /* @__PURE__ */ new Map();
  unitLabels = [];
  colorInput;
  swatch;
  fillBox;
  turnsBox;
  fabricBox;
  deleteButton;
  reason;
  loads;
  // What the chosen material's fields hold in the pattern
  current = {};
  list;
  listener = (_document, changes) => {
    if (this.dialog.open && (changes.has("pattern") || changes.has("objectsReplaced"))) {
      this.loads.push(this.grid.index);
    }
  };
  constructor(document2, events) {
    this.document = document2;
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.dialog = make("dialog");
    this.dialog.className = "materials-dialog";
    const title = make("h2");
    title.textContent = STRINGS.materialsTitle;
    this.grid = new MaterialGrid({
      select: (index) => {
        this.clearRefused();
        this.loads.push(index);
      },
      activate: () => {
        this.typed.get("name")?.focus();
      }
    });
    const newButton = this.button(STRINGS.materialsNew, STRINGS.materialsNewHint, () => {
      this.run(this.addMaterial());
    });
    this.deleteButton = this.button(STRINGS.materialsDelete, STRINGS.materialsDeleteHint, () => {
      this.run(this.deleteMaterial());
    });
    const leftButtons = make("div");
    leftButtons.className = "list-buttons";
    leftButtons.append(newButton, this.deleteButton);
    const left = make("div");
    left.className = "materials-left";
    left.append(this.grid.element, leftButtons);
    this.fields = make("div");
    this.fields.className = "materials-fields";
    this.addTyped("name", STRINGS.materialsName, "", false);
    this.colorInput = make("input");
    this.colorInput.type = "color";
    this.colorInput.id = "material-color";
    this.colorInput.addEventListener("change", () => {
      this.run(this.commit("color", this.colorInput.value.toUpperCase(), void 0));
    });
    this.swatch = make("span");
    this.swatch.className = "material-swatch large";
    const colorRow = make("div");
    colorRow.className = "materials-row";
    colorRow.append(this.swatch, this.colorInput);
    this.fields.append(this.caption(STRINGS.materialsColour, this.colorInput.id), colorRow);
    this.fillBox = this.choiceBox("material-fill", STRINGS.materialsFill, "", (value) => {
      this.run(this.commit("fill", value, void 0));
    });
    this.addTyped("allowance", STRINGS.materialsAllowance, STRINGS.materialsAllowanceHint, true);
    this.addTyped("width", STRINGS.materialsWidth, STRINGS.materialsWidthHint, true);
    this.addTyped("length", STRINGS.materialsLength, STRINGS.materialsLengthHint, true);
    this.turnsBox = make("input");
    this.turnsBox.type = "checkbox";
    this.turnsBox.addEventListener("change", () => {
      this.run(this.commit("allowTurns", this.turnsBox.checked ? TRUE_TEXT : FALSE_TEXT, void 0));
    });
    const turns = make("label");
    turns.className = "materials-check";
    turns.title = STRINGS.materialsTurnsHint;
    turns.append(this.turnsBox, STRINGS.materialsTurns);
    this.fields.append(turns);
    this.fabricBox = this.choiceBox(
      "material-fabric",
      STRINGS.materialsFabric,
      STRINGS.materialsFabricHint,
      (value) => {
        this.run(this.commit("fabric", value, void 0));
      }
    );
    this.reason = make("div");
    this.reason.className = "materials-reason";
    this.fields.append(this.reason);
    const body = make("div");
    body.className = "materials-body";
    body.append(left, this.fields);
    const close = this.button(STRINGS.materialsClose, "", () => {
      this.dialog.close();
    });
    const bottom = make("div");
    bottom.className = "materials-bottom";
    bottom.append(close);
    this.dialog.append(title, body, bottom);
    this.dialog.addEventListener("keydown", (event) => {
      this.keyDown(event);
    });
    window.document.body.append(this.dialog);
    this.loads = new LatestOnly(
      async (index) => this.load(index),
      (error) => {
        events.failed(error);
      }
    );
    document2.addListener(this.listener);
  }
  // Opens on the material at the place given, or the first
  open(index) {
    this.clearRefused();
    this.reason.textContent = "";
    this.grid.paintChosen(Math.max(index, 0));
    this.loads.push(Math.max(index, 0));
    this.dialog.showModal();
    this.grid.element.focus();
  }
  dispose() {
    this.document.removeListener(this.listener);
    this.dialog.remove();
  }
  button(caption, hint, action) {
    const button = window.document.createElement("button");
    button.type = "button";
    button.textContent = caption;
    button.title = hint;
    button.addEventListener("click", action);
    return button;
  }
  caption(text, forId) {
    const label = window.document.createElement("label");
    label.textContent = text;
    label.htmlFor = forId;
    return label;
  }
  choiceBox(id, caption, hint, commit) {
    const box = window.document.createElement("select");
    box.id = id;
    box.title = hint;
    box.addEventListener("change", () => {
      commit(box.value);
    });
    this.fields.append(this.caption(caption, id), box);
    return box;
  }
  // A field typed in, with the pattern's unit after it for a length
  addTyped(field, caption, hint, length) {
    const make = window.document.createElement.bind(window.document);
    const input = make("input");
    input.type = "text";
    input.id = `material-${field}`;
    input.title = hint;
    input.autocomplete = "off";
    input.spellcheck = false;
    input.addEventListener("input", () => {
      input.dataset.typed = "true";
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        this.run(this.commit(field, input.value, input));
        event.preventDefault();
      } else if (event.key === "Escape" && this.holdsChange(field, input)) {
        this.putBack(field, input);
        event.preventDefault();
      }
    });
    input.addEventListener("blur", () => {
      if (input.dataset.typed === "true") {
        this.run(this.commit(field, input.value, input));
      }
    });
    this.typed.set(field, input);
    if (length) {
      const unit = make("span");
      unit.className = "materials-unit";
      this.unitLabels.push(unit);
      const row = make("div");
      row.className = "materials-row";
      row.append(input, unit);
      this.fields.append(this.caption(caption, input.id), row);
    } else {
      this.fields.append(this.caption(caption, input.id), input);
    }
  }
  holdsChange(field, input) {
    return input.classList.contains("refused") || input.value !== (stringField(this.current, field) ?? "");
  }
  putBack(field, input) {
    input.value = stringField(this.current, field) ?? "";
    input.classList.remove("refused");
    delete input.dataset.typed;
    this.reason.textContent = "";
  }
  clearRefused() {
    for (const input of this.typed.values()) {
      input.classList.remove("refused");
      delete input.dataset.typed;
    }
  }
  run(pending) {
    pending.catch((error) => {
      this.events.failed(error);
    });
  }
  async load(index) {
    const list = parseMaterials(await this.document.read("editor_materials"));
    this.list = list;
    const chosen = Math.max(0, Math.min(index, list.rows.length - 1));
    this.grid.show(list.rows);
    this.grid.paintChosen(chosen);
    for (const unit of this.unitLabels) {
      unit.textContent = list.unit;
    }
    this.fillChoices(
      this.fillBox,
      list.fills.map((fill) => [fill.name, fill.caption])
    );
    this.fillChoices(
      this.fabricBox,
      list.fabrics.map((fabric) => [fabric.name, fabric.caption])
    );
    if (list.rows.length === 0) {
      return;
    }
    this.current = await this.document.read("editor_material", { index: chosen });
    this.showFields();
  }
  fillChoices(box, choices) {
    if (box.options.length === choices.length) {
      return;
    }
    box.replaceChildren(...choices.map(([value, caption]) => new Option(caption, value)));
  }
  // A field holding a refused value, or typing not yet committed, keeps it
  showFields() {
    const current = this.current;
    for (const [field, input] of this.typed) {
      if (!input.classList.contains("refused") && input.dataset.typed !== "true") {
        input.value = stringField(current, field) ?? "";
      }
    }
    const color = stringField(current, "color") ?? "#000000";
    this.colorInput.value = color.toLowerCase();
    const fill = stringField(current, "fill") ?? "tint";
    const row = this.list?.rows[this.grid.index];
    paintSwatch(this.swatch, color, fill, row?.hatchAngle ?? 0);
    this.fillBox.value = fill;
    this.turnsBox.checked = stringField(current, "allowTurns") === TRUE_TEXT;
    this.fabricBox.value = stringField(current, "fabric") ?? "";
    this.deleteButton.disabled = booleanField(current, "canDelete") !== true;
  }
  // Input is the field the text came from, to mark a refusal on
  async commit(field, text, input) {
    const index = this.grid.index;
    if (index < 0) {
      return;
    }
    const answer = await this.document.call("editor_material_set", { index, field, text });
    const done = booleanField(answer, "done") === true;
    if (input !== void 0) {
      input.classList.toggle("refused", !done);
      if (done) {
        delete input.dataset.typed;
      }
    }
    this.reason.textContent = done ? "" : stringField(answer, "reason") ?? "";
    if (!done) {
      this.showFields();
    }
  }
  async addMaterial() {
    const answer = await this.document.call("editor_material_add");
    const index = Number(answer.index ?? -1);
    if (index < 0) {
      return;
    }
    this.clearRefused();
    this.grid.paintChosen(index);
    await this.load(index);
    const name = this.typed.get("name");
    name?.focus();
    name?.select();
  }
  async deleteMaterial() {
    const answer = await this.document.call("editor_material_delete", { index: this.grid.index });
    this.reason.textContent = booleanField(answer, "done") === true ? "" : stringField(answer, "reason") ?? "";
  }
  // Undo and Redo, as in the main window, unless a field holds typing not committed
  keyDown(event) {
    const step = this.events.historyKey(event);
    if (step === void 0) {
      return;
    }
    const focused = window.document.activeElement;
    for (const [field, input] of this.typed) {
      if (input === focused && this.holdsChange(field, input)) {
        return;
      }
    }
    this.clearRefused();
    this.reason.textContent = "";
    this.run(step === "redo" ? this.document.redo() : this.document.undo());
    event.preventDefault();
    event.stopPropagation();
  }
};

// src/ui/printDialog.ts
var PAPERS = ["A4", "A3", "Letter"];
var LETTER_REGIONS = /* @__PURE__ */ new Set(["US", "CA", "MX", "PH", "CL", "CO", "VE"]);
function usualPaper() {
  const region = navigator.language.split("-")[1]?.toUpperCase() ?? "";
  return LETTER_REGIONS.has(region) ? "Letter" : "A4";
}
var PrintDialog = class {
  document;
  events;
  dialog;
  paperBox;
  openButton;
  downloadButton;
  notes;
  constructor(document2, events) {
    this.document = document2;
    this.events = events;
    const make = window.document.createElement.bind(window.document);
    this.dialog = make("dialog");
    this.dialog.className = "print-dialog";
    const title = make("h2");
    title.textContent = STRINGS.printTitle;
    const about = make("p");
    about.className = "print-about";
    about.textContent = STRINGS.printAbout;
    const paperLabel = make("label");
    paperLabel.textContent = STRINGS.printPaper;
    this.paperBox = make("select");
    this.paperBox.id = "print-paper";
    paperLabel.htmlFor = this.paperBox.id;
    for (const paper of PAPERS) {
      this.paperBox.add(new Option(paper, paper));
    }
    this.paperBox.value = usualPaper();
    const paperRow = make("div");
    paperRow.className = "print-row";
    paperRow.append(paperLabel, this.paperBox);
    this.notes = make("div");
    this.notes.className = "print-notes";
    this.openButton = this.button(STRINGS.printOpen, STRINGS.printOpenHint, () => {
      const tab = window.open("", "_blank");
      this.run(this.make(tab));
    });
    this.openButton.classList.add("default");
    this.downloadButton = this.button(STRINGS.printDownload, STRINGS.printDownloadHint, () => {
      this.run(this.make(void 0));
    });
    const close = this.button(STRINGS.printClose, "", () => {
      this.dialog.close();
    });
    const buttons = make("div");
    buttons.className = "print-buttons";
    buttons.append(this.openButton, this.downloadButton, close);
    this.dialog.append(title, about, paperRow, this.notes, buttons);
    window.document.body.append(this.dialog);
  }
  open() {
    this.notes.textContent = "";
    this.notes.classList.remove("refused");
    this.dialog.showModal();
    this.openButton.focus();
  }
  dispose() {
    this.dialog.remove();
  }
  button(caption, hint, action) {
    const button = window.document.createElement("button");
    button.type = "button";
    button.textContent = caption;
    button.title = hint;
    button.addEventListener("click", action);
    return button;
  }
  run(pending) {
    pending.catch((error) => {
      this.setBusy(false);
      this.notes.textContent = "";
      this.events.failed(error);
    });
  }
  setBusy(busy) {
    this.openButton.disabled = busy;
    this.downloadButton.disabled = busy;
  }
  // Tab is the window opened for the viewer, or undefined to download
  async make(tab) {
    this.notes.classList.remove("refused");
    this.notes.textContent = STRINGS.printMaking;
    this.setBusy(true);
    const fileName = this.events.fileName();
    const answer = await this.document.read("editor_print", { paper: this.paperBox.value, fileName });
    this.setBusy(false);
    if (booleanField(answer, "done") !== true) {
      tab?.close();
      this.notes.textContent = stringField(answer, "reason") ?? "";
      this.notes.classList.add("refused");
      return;
    }
    const warnings = stringsField(answer, "warnings") ?? [];
    this.notes.textContent = warnings.join("\n");
    const blob = pdfBlob(stringField(answer, "pdf") ?? "");
    const pdfName = `${fileName.replace(/\.[^.]*$/, "")}.pdf`;
    const done = deliverPdf(tab, pdfName, blob);
    if (done === "opened") {
      this.events.message(STRINGS.printOpened);
    } else if (done === "blocked") {
      this.events.message(STRINGS.printBlocked(pdfName));
    } else {
      this.events.message(STRINGS.printDownloaded(pdfName));
    }
  }
};

// src/ui/materialPanel.ts
var MaterialsPanel = class {
  element;
  document;
  grid;
  cutList;
  loads;
  shown = false;
  stale = true;
  listener = (_document, changes) => {
    if (changes.has("pattern") || changes.has("objectsReplaced")) {
      this.reload();
    }
  };
  constructor(document2, events) {
    this.document = document2;
    const make = window.document.createElement.bind(window.document);
    this.element = make("div");
    this.element.className = "materials";
    this.grid = new MaterialGrid({
      select: () => void 0,
      activate: (index) => {
        events.edit(index);
      }
    });
    const cutGroup = make("fieldset");
    cutGroup.className = "material-cut-list";
    const cutTitle = make("legend");
    cutTitle.textContent = STRINGS.materialCutList;
    this.cutList = make("pre");
    cutGroup.append(cutTitle, this.cutList);
    const edit = make("button");
    edit.type = "button";
    edit.className = "material-edit";
    edit.textContent = STRINGS.materialEdit;
    edit.title = STRINGS.materialEditHint;
    edit.addEventListener("click", () => {
      events.edit(this.grid.index);
    });
    const buttons = make("div");
    buttons.className = "list-buttons";
    buttons.append(edit);
    this.element.append(this.grid.element, cutGroup, buttons);
    this.loads = new LatestOnly(
      async () => this.load(),
      (error) => {
        events.failed(error);
      }
    );
    document2.addListener(this.listener);
  }
  setShown(shown) {
    this.shown = shown;
    if (shown && this.stale) {
      this.reload();
    }
  }
  dispose() {
    this.document.removeListener(this.listener);
    this.element.remove();
  }
  reload() {
    if (!this.shown) {
      this.stale = true;
      return;
    }
    this.stale = false;
    this.loads.push(0);
  }
  async load() {
    const list = parseMaterials(await this.document.read("editor_materials"));
    this.grid.show(list.rows);
    this.cutList.textContent = list.cutList;
  }
};

// src/ui/fileAccess.ts
var PATTERN_EXTENSION = ".sloper";
var MEASUREMENTS_EXTENSION = ".slm";
var LAYOUT_EXTENSION = ".slayout";
var PATTERN_TYPE = {
  description: STRINGS.patternFiles,
  accept: { "application/json": [PATTERN_EXTENSION] }
};
var MEASUREMENTS_TYPE = {
  description: STRINGS.measurementFiles,
  accept: { "application/json": [MEASUREMENTS_EXTENSION] }
};
var LAYOUT_TYPE = {
  description: STRINGS.layoutFileType,
  accept: { "application/json": [LAYOUT_EXTENSION] }
};
var PATTERNS_ID = "patterns";
var MEASUREMENTS_ID = "measurements";
function isFilePickers(value) {
  return ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"].every(
    (name) => typeof Reflect.get(value, name) === "function"
  );
}
function pickers() {
  return isFilePickers(window) ? window : void 0;
}
function cancelled(error) {
  return error instanceof DOMException && error.name === "AbortError";
}
async function permission(handle, mode, ask) {
  const methods = handle;
  if (methods.queryPermission === void 0) {
    return true;
  }
  if (await methods.queryPermission({ mode }) === "granted") {
    return true;
  }
  if (!ask || methods.requestPermission === void 0) {
    return false;
  }
  try {
    return await methods.requestPermission({ mode }) === "granted";
  } catch {
    return false;
  }
}
function walkPath(from, path) {
  const parts = [...from];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (parts.length === 0) {
        return void 0;
      }
      parts.pop();
    } else if (part !== "" && part !== ".") {
      parts.push(part);
    }
  }
  return parts;
}
function relativePath(fromFile, toFile) {
  const fromFolder = fromFile.slice(0, -1);
  let shared = 0;
  while (shared < fromFolder.length && shared < toFile.length - 1 && fromFolder[shared] === toFile[shared]) {
    shared++;
  }
  return [...fromFolder.slice(shared).map(() => ".."), ...toFile.slice(shared)].join("/");
}
async function fileAt(folder, parts) {
  const name = parts.at(-1);
  if (name === void 0) {
    return void 0;
  }
  try {
    let at = folder;
    for (const part of parts.slice(0, -1)) {
      at = await at.getDirectoryHandle(part);
    }
    return await at.getFileHandle(name);
  } catch {
    return void 0;
  }
}
async function storedFolders() {
  return (await allRecords(FOLDERS_STORE)).filter((item) => item instanceof FileSystemDirectoryHandle);
}
var FileAccess = class _FileAccess {
  pickers;
  // Kept here too, should the browser's storage be closed to the page
  folders = [];
  loaded = false;
  constructor(filePickers) {
    this.pickers = filePickers;
  }
  // Undefined where the browser has no File System Access
  static create() {
    const found = pickers();
    return found === void 0 ? void 0 : new _FileAccess(found);
  }
  // A pattern, with its measurement file if the user picks that too; empty when cancelled
  async openPattern(startIn) {
    try {
      return await this.pickers.showOpenFilePicker({
        id: PATTERNS_ID,
        multiple: true,
        types: [PATTERN_TYPE, MEASUREMENTS_TYPE],
        ...startIn === void 0 ? {} : { startIn }
      });
    } catch (error) {
      if (cancelled(error)) {
        return [];
      }
      throw error;
    }
  }
  // A layout with its patterns and measurement files, or patterns to start
  // one, as the Publish app's Open takes them; empty when cancelled
  async openLayout(startIn) {
    return this.openMany([LAYOUT_TYPE, PATTERN_TYPE, MEASUREMENTS_TYPE], startIn);
  }
  // Patterns, or measurement files, to add to a layout; empty when cancelled
  async openSources(kind, startIn) {
    return kind === "pattern" ? this.openMany([PATTERN_TYPE, MEASUREMENTS_TYPE], startIn) : this.openMany([MEASUREMENTS_TYPE], startIn);
  }
  async openMany(types, startIn) {
    try {
      return await this.pickers.showOpenFilePicker({
        id: PATTERNS_ID,
        multiple: true,
        types,
        ...startIn === void 0 ? {} : { startIn }
      });
    } catch (error) {
      if (cancelled(error)) {
        return [];
      }
      throw error;
    }
  }
  // Another pattern, to import its variables; undefined when cancelled
  async openOtherPattern(startIn) {
    try {
      const [handle] = await this.pickers.showOpenFilePicker({
        id: PATTERNS_ID,
        types: [PATTERN_TYPE],
        ...startIn === void 0 ? {} : { startIn }
      });
      return handle;
    } catch (error) {
      if (cancelled(error)) {
        return void 0;
      }
      throw error;
    }
  }
  // A measurement file, starting beside the pattern
  async openMeasurements(startIn) {
    try {
      const [handle] = await this.pickers.showOpenFilePicker({
        id: MEASUREMENTS_ID,
        types: [MEASUREMENTS_TYPE],
        ...startIn === void 0 ? {} : { startIn }
      });
      return handle;
    } catch (error) {
      if (cancelled(error)) {
        return void 0;
      }
      throw error;
    }
  }
  // Where to save a new file; undefined when cancelled
  async chooseSave(suggestedName, kind, startIn) {
    const types = { pattern: PATTERN_TYPE, measurements: MEASUREMENTS_TYPE, layout: LAYOUT_TYPE };
    try {
      return await this.pickers.showSaveFilePicker({
        id: kind === "measurements" ? MEASUREMENTS_ID : PATTERNS_ID,
        suggestedName,
        types: [types[kind]],
        ...startIn === void 0 ? {} : { startIn }
      });
    } catch (error) {
      if (cancelled(error)) {
        return void 0;
      }
      throw error;
    }
  }
  // Asks for a folder that holds the pattern and its measurements, which is
  // remembered; undefined when cancelled
  async grantFolder(startIn) {
    let folder;
    try {
      folder = await this.pickers.showDirectoryPicker({
        id: PATTERNS_ID,
        mode: "readwrite",
        ...startIn === void 0 ? {} : { startIn }
      });
    } catch (error) {
      if (cancelled(error)) {
        return void 0;
      }
      throw error;
    }
    await this.loadFolders();
    if (!await this.isKnown(folder)) {
      this.folders.push(folder);
      try {
        await putRecord(FOLDERS_STORE, folder);
      } catch {
      }
    }
    return folder;
  }
  // The file a pattern records, by its path from the pattern, in a granted
  // folder that holds the pattern. Ask lets it ask for leave to read a
  // folder, which needs a click the user has just made.
  async findBeside(pattern, path, ask) {
    await this.loadFolders();
    let needsLeave;
    for (const folder of this.folders) {
      const place = await this.placeIn(folder, pattern);
      if (place === void 0) {
        continue;
      }
      if (!await permission(folder, "readwrite", ask)) {
        needsLeave ??= folder;
        continue;
      }
      const parts = walkPath(place.slice(0, -1), path);
      const file = parts === void 0 ? void 0 : await fileAt(folder, parts);
      if (file !== void 0) {
        return { file, needsLeave: void 0 };
      }
    }
    return { file: void 0, needsLeave };
  }
  // The path from the pattern to a file, when a granted folder holds both
  async pathBetween(pattern, file) {
    await this.loadFolders();
    for (const folder of this.folders) {
      const [from, to] = await Promise.all([this.placeIn(folder, pattern), this.placeIn(folder, file)]);
      if (from !== void 0 && to !== void 0) {
        return relativePath(from, to);
      }
    }
    return void 0;
  }
  // Writes the file, asking for leave first: call it while the user's click counts
  async write(handle, text) {
    if (!await permission(handle, "readwrite", true)) {
      return false;
    }
    const stream = await handle.createWritable();
    await stream.write(text);
    await stream.close();
    return true;
  }
  // Asks for leave to write the file while the user's click counts; false when refused
  async mayWrite(handle) {
    return permission(handle, "readwrite", true);
  }
  async placeIn(folder, handle) {
    try {
      return await folder.resolve(handle) ?? void 0;
    } catch {
      return void 0;
    }
  }
  async isKnown(folder) {
    for (const known of this.folders) {
      if (await known.isSameEntry(folder)) {
        return true;
      }
    }
    return false;
  }
  async loadFolders() {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    try {
      this.folders = [...await storedFolders(), ...this.folders];
    } catch {
    }
  }
};

// src/ui/examples.ts
async function fetchExampleFile(address) {
  const response = await fetch(address);
  if (!response.ok) {
    return void 0;
  }
  return new File([await response.text()], baseName(address.pathname));
}

// src/ui/formulaCompleter.ts
var MAX_ROWS = 8;
var MIN_WIDTH = 220;
var FormulaCompleter = class {
  document;
  list;
  updates;
  field;
  // The object or variable whose formula it is, by ID
  target;
  items = [];
  from = 0;
  upto = 0;
  chosen = 0;
  constructor(document2, fail) {
    this.document = document2;
    this.list = window.document.createElement("ul");
    this.list.className = "completer";
    this.list.hidden = true;
    this.list.setAttribute("role", "listbox");
    this.list.addEventListener("mousedown", (event) => {
      event.preventDefault();
      const item = event.target instanceof Element ? event.target.closest("li") : null;
      if (item !== null) {
        this.chosen = Number(item.dataset.index);
        this.accept();
      }
    });
    window.document.body.append(this.list);
    this.updates = new LatestOnly(async (explicit) => this.load(explicit), fail);
  }
  get visible() {
    return this.list.hidden !== true;
  }
  // Looks again at the text round the field's caret; hides when there is nothing to offer
  update(field, target, explicit) {
    this.field = field;
    this.target = target;
    this.updates.push(explicit);
  }
  hide() {
    this.updates.clear();
    this.list.hidden = true;
  }
  // True when the list used the key
  handleKey(event) {
    if (!this.visible) {
      return false;
    }
    switch (event.key) {
      case "ArrowUp":
        this.choose(Math.max(this.chosen - 1, 0));
        break;
      case "ArrowDown":
        this.choose(Math.min(this.chosen + 1, this.items.length - 1));
        break;
      case "Enter":
      case "Tab":
        this.accept();
        break;
      case "Escape":
        this.hide();
        break;
      default:
        return false;
    }
    event.preventDefault();
    return true;
  }
  dispose() {
    this.list.remove();
  }
  async load(explicit) {
    const field = this.field;
    if (field === void 0 || !field.isConnected) {
      this.hide();
      return;
    }
    const params = {
      text: field.value,
      caret: field.selectionStart ?? field.value.length,
      explicit
    };
    if (this.target !== void 0) {
      params.id = this.target;
    }
    const answer = await this.document.read("editor_complete", params);
    if (!field.isConnected || field !== this.field) {
      return;
    }
    this.items = recordsField(answer, "items").map((item) => ({
      name: stringField(item, "name") ?? "",
      insert: stringField(item, "insert") ?? "",
      detail: stringField(item, "detail") ?? ""
    }));
    this.from = numberField(answer, "from") ?? 0;
    this.upto = numberField(answer, "upto") ?? 0;
    if (this.items.length === 0) {
      this.list.hidden = true;
      return;
    }
    this.list.replaceChildren(
      ...this.items.map((item, index) => {
        const line = window.document.createElement("li");
        line.dataset.index = String(index);
        line.setAttribute("role", "option");
        line.textContent = item.name;
        if (item.detail !== "") {
          const detail = window.document.createElement("span");
          detail.textContent = item.detail;
          line.append(detail);
        }
        return line;
      })
    );
    this.choose(0);
    this.place(field);
    this.list.hidden = false;
  }
  choose(index) {
    this.chosen = index;
    for (const [at, line] of [...this.list.children].entries()) {
      line.classList.toggle("chosen", at === index);
      line.setAttribute("aria-selected", String(at === index));
    }
    this.list.children[index]?.scrollIntoView({ block: "nearest" });
  }
  // Under the field, or over it when the window has no room below
  place(field) {
    const bounds = field.getBoundingClientRect();
    const width = Math.max(bounds.width, MIN_WIDTH);
    this.list.style.width = `${String(width)}px`;
    this.list.style.maxHeight = `${String(MAX_ROWS * 1.6)}em`;
    this.list.style.left = `${String(Math.max(0, Math.min(bounds.left, window.innerWidth - width)))}px`;
    this.list.style.top = `${String(bounds.bottom)}px`;
    this.list.hidden = false;
    const height = this.list.getBoundingClientRect().height;
    if (bounds.bottom + height > window.innerHeight) {
      this.list.style.top = `${String(Math.max(0, bounds.top - height))}px`;
    }
  }
  // Puts the chosen item in place of the word, as ApplyCompletion does
  accept() {
    const field = this.field;
    const item = this.items[this.chosen];
    if (field === void 0 || item === void 0) {
      return;
    }
    const text = field.value.slice(0, this.from) + item.insert + field.value.slice(this.upto);
    const caret = this.from + item.insert.length;
    this.hide();
    field.value = text;
    field.setSelectionRange(caret, caret);
    if (text[caret - 1] === ".") {
      this.update(field, this.target, false);
    }
  }
};

// src/ui/listPanel.ts
function refusalKey(key, column) {
  return `${key}	${String(column)}`;
}
var ListPanel = class {
  element;
  document;
  header;
  events;
  // Several rows can be chosen at once with Ctrl or Shift
  multiSelect = true;
  search;
  scroller;
  widths;
  head;
  body;
  refreshes;
  rows = [];
  selected = [];
  // The selected row is brought into view once it is listed
  revealPending = false;
  anchor = "";
  shown = false;
  // Changes came while the tab was hidden, or while a cell was open
  stale = true;
  editable = [];
  formula = [];
  currentColumn = 0;
  open;
  pendingCommits = /* @__PURE__ */ new Set();
  // Refused text by row and column, shown over the value it would have replaced
  refusals = /* @__PURE__ */ new Map();
  completer;
  listener = (_document, changes) => {
    if (changes.has("objectsReplaced")) {
      this.refusals.clear();
    }
    if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements")) {
      this.refresh();
    }
  };
  constructor(document2, events, columns) {
    this.document = document2;
    this.events = events;
    this.element = window.document.createElement("div");
    this.element.className = "list-panel";
    this.header = window.document.createElement("div");
    this.header.className = "list-header";
    this.search = window.document.createElement("input");
    this.search.type = "search";
    this.search.placeholder = STRINGS.listSearch;
    this.search.setAttribute("aria-label", STRINGS.listSearch);
    this.search.addEventListener("input", () => {
      this.refresh();
    });
    this.header.append(this.search);
    this.scroller = window.document.createElement("div");
    this.scroller.className = "list-scroller";
    this.scroller.tabIndex = 0;
    this.scroller.addEventListener("keydown", (event) => {
      this.gridKey(event);
    });
    const table = window.document.createElement("table");
    table.className = "list-grid";
    this.widths = window.document.createElement("colgroup");
    this.head = table.createTHead().insertRow();
    this.setColumns(columns);
    table.prepend(this.widths);
    this.body = table.createTBody();
    this.body.addEventListener("mousedown", (event) => {
      this.rowPressed(event);
    });
    this.body.addEventListener("dblclick", (event) => {
      if (this.isEditable) {
        if (!(event.target instanceof HTMLInputElement)) {
          this.openCell("");
        }
      } else {
        this.events.zoom();
      }
    });
    this.scroller.append(table);
    this.element.append(this.header, this.scroller);
    this.refreshes = new LatestOnly(
      async () => this.loadRows(),
      (error) => {
        this.report(error);
      }
    );
    if (document2 instanceof PatternDocument) {
      document2.addListener(this.listener);
    }
  }
  // Makes the edit; done false refuses it, with the reason shown to the user
  async commitCell(_key, _column, _text) {
    return Promise.resolve({ done: false, reason: "" });
  }
  // Whether the row's cell can be opened; by default its column decides
  cellEditable(_key, column) {
    return this.editable[column] === true;
  }
  // The text an opened cell starts with, from the text it shows
  cellEditText(_key, _column, shown) {
    return shown;
  }
  // The object or variable a formula column's row is, for completion
  completionTarget(key) {
    return /^\d+$/.test(key) ? Number(key) : void 0;
  }
  // Delete was pressed in the list
  deleteRequested() {
  }
  // The current cell moved to another column of the chosen row
  columnChanged() {
  }
  // The column of the current cell, from 0
  get chosenColumn() {
    return this.currentColumn;
  }
  // Turns on editing in the grid. Formula columns offer name completion. The
  // current cell keeps its column while that column is still editable.
  setEditableColumns(editable, formula) {
    this.editable = [...editable];
    this.formula = [...formula];
    this.multiSelect = false;
    if (this.editable[this.currentColumn] !== true) {
      this.currentColumn = Math.max(0, this.editable.indexOf(true));
    }
  }
  // Keys of the selected rows
  get selection() {
    return this.selected;
  }
  // The keys of the rows listed, filter and search applied, in list order
  get visibleKeys() {
    return this.rows.map((row) => row.key);
  }
  setShown(shown) {
    this.shown = shown;
    if (shown && this.stale) {
      this.refresh();
    }
  }
  // Follows a selection made elsewhere, without telling select
  showSelection(keys) {
    this.selected = [...keys];
    this.paintSelection();
  }
  // Selects these rows for something chosen elsewhere, such as a problem,
  // and brings the first into view, now or once the list is built
  chooseKeys(keys) {
    this.revealPending = true;
    this.showSelection(keys);
  }
  // Stops listening to the document, so a closed panel is not kept alive
  dispose() {
    if (this.document instanceof PatternDocument) {
      this.document.removeListener(this.listener);
    }
    this.completer?.dispose();
  }
  // The grid's columns, as a measurement table has one a size; the rows are
  // built again by the next refresh
  setColumns(columns) {
    this.widths.replaceChildren(
      ...columns.map((column) => {
        const col = window.document.createElement("col");
        col.style.width = `${String(column.width)}px`;
        return col;
      })
    );
    this.head.replaceChildren(
      ...columns.map((column) => {
        const cell = window.document.createElement("th");
        cell.textContent = column.caption;
        return cell;
      })
    );
  }
  // Builds the rows again, now when the tab shows and no cell is open, else
  // when it next shows or the cell closes
  refresh() {
    if (this.shown && this.open === void 0) {
      this.stale = false;
      this.refreshes.push(0);
    } else {
      this.stale = true;
    }
  }
  // Waits for the rows asked for so far
  async rowsLoaded() {
    await this.refreshes.idle();
  }
  // Selects the row as the user would, and moves to its cell, opening it when edit is set
  focusCell(key, column, edit) {
    this.selected = [key];
    this.anchor = key;
    this.currentColumn = column;
    this.paintSelection();
    this.events.select(this.selected);
    if (edit) {
      this.openCell("");
    } else {
      this.scroller.focus();
    }
  }
  // Drops the refused text kept in cells, as when the edits are reverted
  clearRefusals() {
    this.refusals.clear();
  }
  // A file operation needs the committed table, including a cell that just lost focus.
  async finishCell() {
    this.closeCell(true, 0);
    const results = await Promise.all(this.pendingCommits);
    return results.every((done) => done) && this.refusals.size === 0;
  }
  report(error) {
    if (error instanceof EngineError) {
      this.events.message(error.message);
    } else {
      this.events.failed(error);
    }
  }
  get isEditable() {
    return this.editable.includes(true);
  }
  async loadRows() {
    const rows = await this.buildRows(this.search.value);
    if (this.open !== void 0) {
      this.stale = true;
      return;
    }
    this.rows = rows;
    const shown = new Set(this.rows.map((row) => row.key));
    for (const key of this.refusals.keys()) {
      if (!shown.has(key.split("	")[0] ?? "")) {
        this.refusals.delete(key);
      }
    }
    const lines = this.rows.map((row) => {
      const line = window.document.createElement("tr");
      line.dataset.key = row.key;
      line.classList.toggle("marked", row.marked === true);
      if (row.state === "error" || row.state === "invalid") {
        line.classList.add("failed");
      } else if (row.state === "blocked") {
        line.classList.add("blocked");
      }
      for (const [column, value] of row.cells.entries()) {
        const cell = window.document.createElement("td");
        const refused = this.refusals.get(refusalKey(row.key, column));
        const text = refused ?? value;
        cell.textContent = text;
        cell.title = text;
        cell.classList.toggle("refused", refused !== void 0);
        cell.classList.toggle("warned", row.warned?.[column] === true);
        line.append(cell);
      }
      return line;
    });
    this.body.replaceChildren(...lines);
    this.paintSelection();
  }
  paintSelection() {
    const chosen = new Set(this.selected);
    for (const line of this.body.rows) {
      const selected = chosen.has(line.dataset.key ?? "");
      line.classList.toggle("selected", selected);
      for (const [column, cell] of [...line.cells].entries()) {
        cell.classList.toggle("current", selected && this.isEditable && column === this.currentColumn);
      }
      if (selected && this.revealPending) {
        this.revealPending = false;
        line.scrollIntoView({ block: "nearest" });
      }
    }
  }
  rowPressed(event) {
    if (event.button !== 0 || event.detail > 1 || !(event.target instanceof Element)) {
      return;
    }
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    const cell = event.target.closest("td");
    const key = cell?.parentElement?.dataset.key;
    if (cell === null || key === void 0) {
      return;
    }
    event.preventDefault();
    this.scroller.focus();
    if (this.isEditable) {
      const moved = this.currentColumn !== cell.cellIndex;
      this.currentColumn = cell.cellIndex;
      if (this.selected.length === 1 && this.selected[0] === key) {
        this.paintSelection();
        if (moved) {
          this.columnChanged();
        }
        return;
      }
    }
    const toggle = this.multiSelect && (event.ctrlKey || event.metaKey);
    const extend = this.multiSelect && event.shiftKey;
    this.chooseRow(key, toggle, extend).catch((error) => {
      this.report(error);
    });
  }
  async chooseRow(key, toggle, extend) {
    if (!this.multiSelect) {
      this.selected = [key];
      this.anchor = key;
      this.paintSelection();
      this.events.select(this.selected);
      return;
    }
    const answer = await this.document.read("editor_list_click", {
      visible: this.visibleKeys,
      selected: this.selected,
      anchor: this.anchor,
      clicked: key,
      toggle,
      extend
    });
    this.selected = idsField(answer, "selection");
    if (!extend) {
      this.anchor = key;
    }
    this.paintSelection();
    this.events.select(this.selected);
  }
  // Arrows move, Enter, F2 or typing opens the current cell, Delete asks the tab
  gridKey(event) {
    if (event.target !== this.scroller) {
      return;
    }
    const index = this.rows.findIndex((row) => row.key === this.selected[0]);
    let handled = true;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const next = this.rows[Math.max(0, Math.min(this.rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
      if (next !== void 0) {
        this.chooseRow(next.key, false, false).catch((error) => {
          this.report(error);
        });
        this.body.querySelector(`tr[data-key="${CSS.escape(next.key)}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (this.isEditable && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      this.moveColumn(event.key === "ArrowRight" ? 1 : -1, false);
    } else if (this.isEditable && (event.key === "Enter" || event.key === "F2")) {
      this.openCell("");
    } else if (this.isEditable && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.openCell(event.key);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      this.deleteRequested();
    } else {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  // To the next or previous column, editable ones only when editableOnly
  moveColumn(step, editableOnly) {
    let column = this.currentColumn;
    for (let count = 0; count < this.editable.length; count++) {
      column = Math.max(0, Math.min(this.editable.length - 1, column + step));
      if (!editableOnly || this.editable[column] === true) {
        break;
      }
    }
    const moved = this.currentColumn !== column;
    this.currentColumn = column;
    this.paintSelection();
    if (moved) {
      this.columnChanged();
    }
  }
  // Opens the current cell of the selected row; typed, when given, replaces its text
  openCell(typed) {
    const key = this.selected[0];
    const column = this.currentColumn;
    if (key === void 0 || !this.cellEditable(key, column) || this.open !== void 0) {
      return;
    }
    const row = this.rows.find((each) => each.key === key);
    const cell = this.body.querySelector(`tr[data-key="${CSS.escape(key)}"]`)?.children[column];
    if (row === void 0 || !(cell instanceof HTMLTableCellElement)) {
      return;
    }
    const input = window.document.createElement("input");
    input.className = "cell-editor";
    input.value = typed === "" ? this.refusals.get(refusalKey(key, column)) ?? this.cellEditText(key, column, row.cells[column] ?? "") : typed;
    cell.replaceChildren(input);
    cell.classList.add("editing");
    this.open = { key, column, input };
    input.focus();
    if (typed === "") {
      input.select();
    }
    input.addEventListener("keydown", (event) => {
      this.editorKey(event);
    });
    input.addEventListener("input", () => {
      this.updateCompletion(false);
    });
    input.addEventListener("blur", () => {
      this.closeCell(true, 0);
    });
    if (typed !== "") {
      this.updateCompletion(false);
    }
  }
  editorKey(event) {
    if (this.completer?.handleKey(event) === true) {
      event.stopPropagation();
      return;
    }
    if (event.key === " " && (event.ctrlKey || event.metaKey)) {
      this.updateCompletion(true);
    } else if (event.key === "Enter") {
      this.closeCell(true, 0);
    } else if (event.key === "Tab") {
      this.closeCell(true, event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      this.closeCell(false, 0);
    } else {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
        this.completer?.hide();
      }
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  updateCompletion(explicit) {
    const open = this.open;
    if (open === void 0 || this.formula[open.column] !== true || !(this.document instanceof PatternDocument)) {
      return;
    }
    this.completer ??= new FormulaCompleter(this.document, (error) => {
      this.report(error);
    });
    this.completer.update(open.input, this.completionTarget(open.key), explicit);
  }
  // Closes the open cell, committing its text when commit is set, then moves step columns along
  closeCell(commit, step) {
    const open = this.open;
    if (open === void 0) {
      return;
    }
    this.open = void 0;
    this.completer?.hide();
    const text = open.input.value;
    const id = refusalKey(open.key, open.column);
    const row = this.rows.find((each) => each.key === open.key);
    const unchanged = text === this.cellEditText(open.key, open.column, row?.cells[open.column] ?? "") && !this.refusals.has(id);
    if (!commit) {
      this.refusals.delete(id);
    }
    if (step !== 0) {
      this.moveColumn(step, true);
    }
    this.scroller.focus();
    if (!commit || unchanged) {
      this.refresh();
      return;
    }
    open.input.replaceWith(text);
    const pending = this.commit(open, text).catch((error) => {
      this.report(error);
      this.refresh();
      return false;
    });
    this.pendingCommits.add(pending);
    void pending.then(() => this.pendingCommits.delete(pending));
  }
  // The row's key changed: the selection and a cell opened meanwhile follow it
  // A row's key changed, as a renamed measurement's; the owner hears of it
  // when the row was chosen, as the chosen key is now another
  rekey(from, to) {
    const chosen = this.selected.includes(from);
    this.selected = this.selected.map((key) => key === from ? to : key);
    if (this.anchor === from) {
      this.anchor = to;
    }
    if (this.open?.key === from) {
      this.open.key = to;
    }
    for (const row of this.rows) {
      if (row.key === from) {
        row.key = to;
      }
    }
    for (const line of this.body.rows) {
      if (line.dataset.key === from) {
        line.dataset.key = to;
      }
    }
    this.paintSelection();
    if (chosen) {
      this.events.select(this.selected);
    }
  }
  async commit(open, text) {
    const id = refusalKey(open.key, open.column);
    const result = await this.commitCell(open.key, open.column, text);
    if (result.done) {
      this.refusals.delete(id);
      if (result.key !== void 0 && result.key !== open.key) {
        this.rekey(open.key, result.key);
      }
    } else {
      this.refusals.set(id, text);
      this.events.message(result.reason);
    }
    this.refresh();
    return result.done;
  }
};

// src/ui/measurementsPanel.ts
var COLUMNS = ["key", "value", "description"];
var KEY_COLUMN = 0;
var VALUE_COLUMN = 1;
var MAX_TEST_PERCENT = 20;
var TEST_TICK_PERCENT = 5;
var MEASUREMENTS_EXTENSION2 = ".slm";
var DOWNLOAD_SAVER = {
  prepare: async (path) => Promise.resolve(path),
  write: async (path, text) => {
    downloadText(baseName(path), text);
    return Promise.resolve();
  }
};
var MeasurementsPanel = class extends ListPanel {
  // The pattern's file name, from which a new set's is made
  patternFileName = () => "";
  saver = DOWNLOAD_SAVER;
  // The set's file as the pattern records it, or '' with none
  setFile = "";
  fileLabel;
  sizeRow;
  sizeBox;
  testLabel;
  testSlider;
  testReset;
  addButton;
  saveButton;
  revertButton;
  tests;
  // Keys of the rows Add made, whose key can still be changed
  newKeys = /* @__PURE__ */ new Set();
  pendingCount = 0;
  testPercent = 0;
  hasMeasurements = false;
  constructor(document2, events) {
    super(document2, events, [
      { caption: STRINGS.measurementsKey, width: 120 },
      { caption: STRINGS.measurementsValue, width: 100 },
      { caption: STRINGS.columnDescription, width: 240 }
    ]);
    this.setEditableColumns([true, true, true], [false, false, false]);
    const make = window.document.createElement.bind(window.document);
    const set = make("fieldset");
    set.className = "measurement-set";
    const setTitle = make("legend");
    setTitle.textContent = STRINGS.measurementsSetTitle;
    this.fileLabel = make("span");
    this.fileLabel.id = "measurement-file";
    this.fileLabel.textContent = STRINGS.measurementsNoSet;
    this.sizeRow = make("div");
    this.sizeRow.className = "measurement-row";
    this.sizeRow.hidden = true;
    const sizeLabel = make("label");
    sizeLabel.textContent = STRINGS.measurementsSize;
    this.sizeBox = make("select");
    this.sizeBox.id = "measurement-size";
    sizeLabel.htmlFor = this.sizeBox.id;
    this.sizeBox.addEventListener("change", () => {
      this.run(this.document.call("editor_measurement_size", { size: this.sizeBox.value }).then(() => void 0));
    });
    this.sizeRow.append(sizeLabel, this.sizeBox);
    set.append(setTitle, this.fileLabel, this.sizeRow);
    this.header.prepend(set);
    const test = make("fieldset");
    test.className = "measurement-test";
    test.title = STRINGS.measurementsTestHint;
    const testTitle = make("legend");
    testTitle.textContent = STRINGS.measurementsTestTitle;
    const testRow = make("div");
    testRow.className = "measurement-row";
    this.testLabel = make("span");
    this.testReset = this.button(STRINGS.measurementsTestReset, () => {
      this.testSlider.value = "0";
      this.tests.push(0);
    });
    testRow.append(this.testLabel, this.testReset);
    this.testSlider = make("input");
    this.testSlider.type = "range";
    this.testSlider.id = "measurement-test";
    this.testSlider.min = String(-MAX_TEST_PERCENT);
    this.testSlider.max = String(MAX_TEST_PERCENT);
    this.testSlider.step = "1";
    this.testSlider.value = "0";
    this.testSlider.setAttribute("aria-label", STRINGS.measurementsTestTitle);
    const ticks = make("datalist");
    ticks.id = "measurement-test-ticks";
    for (let percent = -MAX_TEST_PERCENT; percent <= MAX_TEST_PERCENT; percent += TEST_TICK_PERCENT) {
      ticks.append(new Option("", String(percent)));
    }
    this.testSlider.setAttribute("list", ticks.id);
    this.tests = new LatestOnly(
      async (percent) => {
        await this.document.call("editor_measurement_scale", { percent });
      },
      (error) => {
        this.report(error);
      }
    );
    this.testSlider.addEventListener("input", () => {
      this.tests.push(Number(this.testSlider.value));
    });
    test.append(testTitle, testRow, this.testSlider, ticks);
    const buttons = make("div");
    buttons.className = "list-buttons";
    this.addButton = this.button(STRINGS.measurementsAdd, () => {
      this.run(this.addMeasurement());
    });
    this.saveButton = this.button(STRINGS.measurementsSave, () => {
      this.run(this.save());
    });
    this.saveButton.title = STRINGS.measurementsSaveHint;
    this.revertButton = this.button(STRINGS.measurementsRevert, () => {
      this.run(this.revert());
    });
    this.revertButton.title = STRINGS.measurementsRevertHint;
    buttons.append(this.addButton, this.saveButton, this.revertButton);
    this.element.append(test, buttons);
    this.updateControls();
  }
  // Edits not yet saved, which opening another pattern or set would drop
  get hasPending() {
    return this.pendingCount > 0;
  }
  async buildRows(search) {
    const answer = await this.document.read("editor_list_measurements", { search });
    this.pendingCount = numberField(answer, "pendingCount") ?? 0;
    this.testPercent = numberField(answer, "testPercent") ?? 0;
    this.hasMeasurements = booleanField(answer, "hasMeasurements") === true;
    const file = stringField(answer, "file") ?? "";
    this.setFile = file;
    this.fileLabel.textContent = file === "" ? STRINGS.measurementsNoSet : baseName(file);
    this.showSizes(stringsField(answer, "sizes") ?? [], stringField(answer, "size") ?? "");
    this.updateControls();
    this.newKeys = /* @__PURE__ */ new Set();
    return recordsField(answer, "rows").map((row) => {
      const key = stringField(row, "key") ?? "";
      const missing = booleanField(row, "missing") === true;
      const pending = booleanField(row, "pending") === true;
      if (booleanField(row, "isNew") === true) {
        this.newKeys.add(key);
      }
      return {
        key,
        state: missing ? "error" : "valid",
        marked: pending,
        cells: [
          pending ? STRINGS.measurementsEdited(key) : key,
          missing ? STRINGS.measurementsMissing : stringField(row, "value") ?? "",
          missing ? "" : stringField(row, "description") ?? ""
        ]
      };
    });
  }
  // Nothing is edited while trying sizes, since the values shown are scaled;
  // a key is only edited on a row made by Add
  cellEditable(key, column) {
    if (this.testPercent !== 0) {
      return false;
    }
    return column === KEY_COLUMN ? this.newKeys.has(key) : super.cellEditable(key, column);
  }
  cellEditText(key, column, shown) {
    if (column === KEY_COLUMN) {
      return key;
    }
    return column === VALUE_COLUMN && shown === STRINGS.measurementsMissing ? "" : shown;
  }
  async commitCell(key, column, text) {
    const answer = await this.document.read("editor_measurement_set", { key, column: COLUMNS[column], text });
    return {
      done: booleanField(answer, "done") === true,
      reason: stringField(answer, "reason") ?? "",
      key: stringField(answer, "key") ?? key
    };
  }
  button(caption, action) {
    const button = window.document.createElement("button");
    button.type = "button";
    button.textContent = caption;
    button.addEventListener("click", action);
    return button;
  }
  run(pending) {
    pending.catch((error) => {
      this.report(error);
    });
  }
  // The list is put back only when it differs, so a choice being made is not lost
  showSizes(sizes, size) {
    this.sizeRow.hidden = sizes.length === 0;
    const shown = [...this.sizeBox.options].map((option) => option.value);
    if (shown.join("\n") !== sizes.join("\n")) {
      this.sizeBox.replaceChildren(...sizes.map((each) => new Option(each, each)));
    }
    this.sizeBox.value = size;
  }
  updateControls() {
    const testing = this.testPercent !== 0;
    const pending = this.hasPending;
    this.addButton.disabled = testing;
    this.saveButton.disabled = !pending;
    this.revertButton.disabled = !pending;
    this.sizeBox.disabled = pending;
    this.sizeBox.title = pending ? STRINGS.measurementsTestPaused : "";
    this.testSlider.disabled = pending || !this.hasMeasurements;
    this.testReset.disabled = !testing;
    if (this.testSlider !== window.document.activeElement) {
      this.testSlider.value = String(this.testPercent);
    }
    if (testing) {
      const signed = this.testPercent > 0 ? `+${String(this.testPercent)}` : String(this.testPercent);
      this.testLabel.textContent = STRINGS.measurementsTest(STRINGS.measurementsTestOn(signed));
    } else if (pending) {
      this.testLabel.textContent = STRINGS.measurementsTestPaused;
    } else {
      this.testLabel.textContent = STRINGS.measurementsTest(STRINGS.measurementsTestOff);
    }
  }
  // The new row is there once the rows come back, and its key is opened to type
  async addMeasurement() {
    const answer = await this.document.read("editor_measurement_add");
    this.refresh();
    await this.rowsLoaded();
    const key = stringField(answer, "key");
    if (key !== void 0) {
      this.focusCell(key, KEY_COLUMN, true);
    }
  }
  // Makes the edits to the set and downloads its file; with no set, a new
  // one is named after the pattern and recorded beside it
  async save() {
    const pattern = this.patternFileName();
    const stem = pattern === "" ? STRINGS.measurementsNewFile : pattern.replace(/\.[^.]*$/, "");
    const isNew = this.setFile === "";
    const path = await this.saver.prepare(isNew ? stem + MEASUREMENTS_EXTENSION2 : this.setFile, isNew);
    if (path === void 0) {
      return;
    }
    const answer = await this.document.call("editor_measurements_save", { file: path });
    if (booleanField(answer, "done") !== true) {
      this.events.message(stringField(answer, "reason") ?? "");
      return;
    }
    await this.saver.write(stringField(answer, "file") ?? path, stringField(answer, "text") ?? "");
    this.events.message(stringField(answer, "message") ?? "");
    this.refresh();
  }
  async revert() {
    await this.document.read("editor_measurements_revert");
    this.clearRefusals();
    this.events.message("");
    this.refresh();
  }
};

// src/ui/objectsPanel.ts
var FILTERS = [
  ["all", STRINGS.objectsAll],
  ["points", STRINGS.objectsPoints],
  ["edges", STRINGS.objectsEdges],
  ["pieces", STRINGS.objectsPieces],
  ["notes", STRINGS.objectsNotes],
  ["problems", STRINGS.objectsProblems]
];
var ObjectsPanel = class extends ListPanel {
  filter;
  onDelete;
  constructor(document2, events) {
    super(document2, events, [
      { caption: STRINGS.columnName, width: 110 },
      { caption: STRINGS.columnOperation, width: 150 },
      { caption: STRINGS.columnValue, width: 110 },
      { caption: STRINGS.columnState, width: 60 },
      { caption: STRINGS.columnFormulas, width: 240 }
    ]);
    this.filter = window.document.createElement("select");
    this.filter.setAttribute("aria-label", STRINGS.objectsFilter);
    for (const [name, caption] of FILTERS) {
      this.filter.add(new Option(caption, name));
    }
    this.filter.addEventListener("change", () => {
      this.refresh();
    });
    this.header.append(this.filter);
    this.onDelete = () => {
      events.delete();
    };
  }
  // As the desktop's, deletes what is selected on the canvas
  deleteRequested() {
    this.onDelete();
  }
  async buildRows(search) {
    const answer = await this.document.read("editor_list_objects", { filter: this.filter.value, search });
    return recordsField(answer, "rows").map((row) => ({
      key: idField(row, "id") ?? "",
      state: stateField(row),
      cells: ["name", "operation", "value", "stateText", "formulas"].map((name) => stringField(row, name) ?? "")
    }));
  }
};

// src/ui/formulaSuggest.ts
function parseSuggestion(item) {
  return {
    text: stringField(item, "text") ?? "",
    value: numberField(item, "value") ?? 0,
    valueText: stringField(item, "valueText") ?? "",
    deltaText: stringField(item, "deltaText") ?? "",
    range: stringField(item, "range") ?? "",
    sizeValues: stringField(item, "sizeValues") ?? "",
    objects: idsField(item, "objects")
  };
}
var FormulaSuggestList = class {
  element;
  events;
  // The rows' suggestions; undefined for the line saying nothing is close
  rows = [];
  chosen = -1;
  hovered;
  viewIds = "";
  constructor(events) {
    this.events = events;
    this.element = window.document.createElement("ul");
    this.element.className = "suggest-list";
    this.element.setAttribute("role", "listbox");
    this.element.addEventListener("mousedown", (event) => {
      event.preventDefault();
      const suggestion = this.rowAt(event.target);
      if (suggestion !== void 0) {
        this.events.choose(suggestion);
      }
    });
    this.element.addEventListener("mousemove", (event) => {
      this.setHover(this.rowAt(event.target));
    });
    this.element.addEventListener("mouseleave", () => {
      this.setHover(this.chosenRow());
    });
    this.element.addEventListener("scroll", () => {
      this.checkView();
    });
  }
  // Shows editor_suggest's answer; the row chosen stays chosen while its formula is still there
  show(answer) {
    const wasChosen = this.chosenRow()?.text;
    const items = recordsField(answer, "items").map(parseSuggestion);
    const nearest = answer.nearest;
    const sizes = stringsField(answer, "sizes") ?? [];
    this.rows = items;
    if (items.length === 0 && isRecord(nearest)) {
      this.rows = [void 0, parseSuggestion(nearest)];
    }
    const tolerance = stringField(answer, "tolerance") ?? "";
    this.element.replaceChildren(
      ...this.rows.map((suggestion, index) => this.makeRow(suggestion, index, tolerance, sizes))
    );
    const again = this.rows.findIndex((row) => row !== void 0 && row.text === wasChosen);
    this.choose(again);
    this.checkView();
  }
  // The rows at least partly in view; a list not on the page has none
  checkView() {
    const box = this.element.getBoundingClientRect();
    const ids = /* @__PURE__ */ new Set();
    for (const [index, line] of [...this.element.children].entries()) {
      const rect = line.getBoundingClientRect();
      if (rect.bottom > box.top && rect.top < box.bottom) {
        for (const id of this.rows[index]?.objects ?? []) {
          ids.add(id);
        }
      }
    }
    const key = [...ids].join(" ");
    if (key !== this.viewIds) {
      this.viewIds = key;
      this.events.view([...ids]);
    }
  }
  chosenRow() {
    return this.rows[this.chosen];
  }
  // True when the list used the key: Up and Down choose a row, Enter takes the one chosen
  handleKey(event) {
    switch (event.key) {
      case "ArrowUp":
        this.step(-1);
        break;
      case "ArrowDown":
        this.step(1);
        break;
      case "Enter": {
        const suggestion = this.chosenRow();
        if (suggestion === void 0 || event.ctrlKey) {
          return false;
        }
        this.events.choose(suggestion);
        break;
      }
      default:
        return false;
    }
    event.preventDefault();
    return true;
  }
  makeRow(suggestion, index, tolerance, sizes) {
    const line = window.document.createElement("li");
    line.dataset.index = String(index);
    if (suggestion === void 0) {
      line.className = "suggest-none";
      line.textContent = STRINGS.suggestNone(tolerance);
      return line;
    }
    line.setAttribute("role", "option");
    const formula = window.document.createElement("span");
    formula.className = "suggest-formula";
    formula.textContent = suggestion.text;
    const value = window.document.createElement("span");
    value.className = "suggest-value";
    value.textContent = suggestion.valueText;
    const delta = window.document.createElement("span");
    delta.className = "suggest-delta";
    delta.textContent = suggestion.deltaText;
    line.append(formula, value, delta);
    line.title = [suggestion.text, suggestion.sizeValues].filter((part) => part !== "").join("\n");
    const [first, last] = [sizes[0], sizes.at(-1)];
    if (first !== void 0 && last !== void 0) {
      const range = window.document.createElement("span");
      range.className = "suggest-range";
      range.textContent = STRINGS.suggestSizeRange(
        first,
        last,
        suggestion.range === "" ? STRINGS.suggestNoValue : suggestion.range
      );
      line.append(range);
    }
    return line;
  }
  rowAt(target) {
    const line = target instanceof Element ? target.closest("li") : null;
    return line === null ? void 0 : this.rows[Number(line.dataset.index)];
  }
  // Skips the line saying nothing is close
  step(by) {
    let index = this.chosen;
    do {
      index += by;
    } while (index >= 0 && index < this.rows.length && this.rows[index] === void 0);
    if (index >= 0 && index < this.rows.length) {
      this.choose(index);
      this.setHover(this.chosenRow());
    }
  }
  choose(index) {
    this.chosen = index;
    for (const [at, line] of [...this.element.children].entries()) {
      line.classList.toggle("chosen", at === index);
      line.setAttribute("aria-selected", String(at === index));
    }
    this.element.children[index]?.scrollIntoView({ block: "nearest" });
  }
  setHover(suggestion) {
    if (suggestion === this.hovered) {
      return;
    }
    this.hovered = suggestion;
    this.events.hover(suggestion);
  }
};

// src/ui/properties.ts
var ROW_KINDS = [
  "text",
  "name",
  "formula",
  "choice",
  "check",
  "button",
  "problem",
  "number",
  "longText",
  "font",
  "color"
];
var LOCKED_ROW = "locked";
var GRAIN_ROW = "grain";
var GRAIN_POINTS = 2;
var GRAIN_FROM_ROW = "grainFrom";
var GRAIN_TO_ROW = "grainTo";
var OWN_ALLOWANCE_ROW = "ownAllowance";
var WAND_ICON = "icons/wand.svg";
function colorValue(color) {
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : "#000000";
}
function targetParams2(target) {
  return /^\d+$/.test(target) ? { id: Number(target) } : { name: target };
}
function isRowKind(name) {
  return ROW_KINDS.includes(name);
}
function parseRow(row) {
  const kind = stringField(row, "kind") ?? "";
  return {
    id: stringField(row, "id") ?? "",
    kind: isRowKind(kind) ? kind : "text",
    caption: stringField(row, "caption") ?? "",
    text: stringField(row, "text") ?? "",
    field: stringField(row, "field") ?? "",
    suggest: booleanField(row, "suggest") ?? false,
    choices: stringsField(row, "choices") ?? [],
    choice: numberField(row, "choice") ?? -1,
    checked: booleanField(row, "checked") ?? false,
    hint: stringField(row, "hint") ?? "",
    enabled: booleanField(row, "enabled") ?? true,
    value: numberField(row, "value") ?? 0,
    min: numberField(row, "min") ?? 0,
    max: numberField(row, "max") ?? 0,
    step: numberField(row, "step") ?? 1,
    decimals: numberField(row, "decimals") ?? 0,
    color: stringField(row, "color") ?? ""
  };
}
function parseProperties(answer) {
  return {
    id: idField(answer, "id"),
    title: stringField(answer, "title") ?? "",
    locked: booleanField(answer, "locked") ?? false,
    rows: recordsField(answer, "rows").map(parseRow)
  };
}
function layoutOf(properties) {
  return JSON.stringify([
    properties.id ?? properties.title,
    properties.rows.map((row) => [row.id, row.kind, row.choices])
  ]);
}
function vec2Of(value) {
  if (Array.isArray(value)) {
    const x = value[0];
    const y = value[1];
    return typeof x === "number" && typeof y === "number" ? { x, y } : void 0;
  }
  if (isRecord(value)) {
    const x = numberField(value, "x");
    const y = numberField(value, "y");
    return x === void 0 || y === void 0 ? void 0 : { x, y };
  }
  return void 0;
}
function parsePreview(answer) {
  const ghosts = recordsField(answer, "ghosts").map((ghost) => ({
    lines: Array.isArray(ghost.lines) ? ghost.lines.filter((line) => Array.isArray(line) && line.every((n) => typeof n === "number")) : [],
    point: vec2Of(ghost.point)
  }));
  return { position: vec2Of(answer.position), ghosts };
}
var PropertiesPanel = class {
  element;
  document;
  events;
  grid;
  loads;
  completer;
  suggestions;
  previews;
  suggest;
  // The formula fields shown before an edge was given its own allowance: the
  // row added for it is the one not among them
  fieldsBeforeAllowance;
  selection = [];
  shown = false;
  // Changes came while the tab was hidden
  stale = true;
  layout = "";
  current = { id: void 0, title: "", locked: false, rows: [] };
  controls = [];
  listener = (_document, changes) => {
    if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements")) {
      this.reload(changes.has("objectsReplaced"));
    }
  };
  constructor(document2, events) {
    this.document = document2;
    this.events = events;
    this.element = window.document.createElement("div");
    this.element.className = "properties";
    this.grid = window.document.createElement("div");
    this.grid.className = "property-grid";
    this.element.append(this.grid);
    const failed = (error) => {
      events.failed(error);
    };
    this.loads = new LatestOnly(async (replaced) => this.load(replaced), failed);
    this.completer = new FormulaCompleter(document2, failed);
    this.suggestions = new LatestOnly(async () => this.loadSuggestions(), failed);
    this.previews = new LatestOnly(async (suggestion) => this.loadPreview(suggestion), failed);
    document2.addListener(this.listener);
  }
  setShown(shown) {
    this.shown = shown;
    if (shown && this.stale) {
      this.reload(false);
    }
    if (!shown) {
      this.completer.hide();
      this.closeSuggestions();
    }
  }
  // Shows the object when one is selected, else what the selection is
  showSelection(ids) {
    if (ids.join(" ") === this.selection.join(" ")) {
      return;
    }
    this.selection = [...ids];
    this.reload(false);
  }
  dispose() {
    this.closeSuggestions();
    this.document.removeListener(this.listener);
    this.completer.dispose();
    this.element.remove();
  }
  // Replaced says undo, redo or opening replaced the objects, so even the
  // field being typed in follows the pattern
  reload(replaced) {
    if (!this.shown) {
      this.stale = true;
      return;
    }
    this.stale = false;
    this.loads.push(replaced);
  }
  async load(replaced) {
    const selection = this.selection.map((id) => /^\d+$/.test(id) ? Number(id) : id);
    const properties = parseProperties(await this.document.read("editor_properties", { selection }));
    const layout = layoutOf(properties);
    this.current = properties;
    if (layout !== this.layout) {
      this.layout = layout;
      this.build();
    }
    this.fill(replaced);
    this.followSuggestions();
    this.focusNewAllowance();
  }
  focusNewAllowance() {
    const before = this.fieldsBeforeAllowance;
    if (before === void 0) {
      return;
    }
    const added = this.controls.find((each) => each.row.kind === "formula" && !before.has(each.row.field));
    if (added?.field !== void 0) {
      this.fieldsBeforeAllowance = void 0;
      added.field.focus();
      added.field.select();
    }
  }
  build() {
    this.completer.hide();
    this.suggest?.list.element.remove();
    this.controls = [];
    this.grid.replaceChildren();
    const { id, title, rows } = this.current;
    if (id === void 0) {
      const empty = window.document.createElement("div");
      empty.className = "property-title";
      empty.textContent = title;
      this.grid.append(empty);
      return;
    }
    for (const row of rows) {
      this.controls.push(this.addRow(id, row));
    }
  }
  addRow(target, row) {
    if (row.kind === "problem") {
      const problem = window.document.createElement("div");
      problem.className = "property-problem";
      problem.dataset.row = row.id;
      this.grid.append(problem);
      return { row, control: problem, text: problem };
    }
    const caption = window.document.createElement("label");
    caption.className = "property-caption";
    caption.textContent = row.caption;
    caption.title = row.caption;
    const value = window.document.createElement("div");
    value.className = "property-value";
    value.dataset.row = row.id;
    this.grid.append(caption, value);
    const control = this.makeControl(target, row, value);
    control.cell = value;
    if (row.hint !== "") {
      control.control.title = row.hint;
      if (control.field !== void 0) {
        control.field.title = row.hint;
      }
    }
    if (control.control !== value) {
      const controlId = `property-${row.id}`;
      control.control.id = controlId;
      caption.htmlFor = controlId;
    }
    return control;
  }
  makeControl(target, row, value) {
    switch (row.kind) {
      case "name":
      case "formula":
      case "longText":
      case "font":
        return this.makeField(target, row, value);
      case "choice": {
        const box = window.document.createElement("select");
        row.choices.forEach((choice, index) => {
          box.add(new Option(choice, String(index)));
        });
        box.addEventListener("change", () => {
          this.choose(target, row.id, Number(box.value));
        });
        value.append(box);
        return { row, control: box };
      }
      case "check": {
        const box = window.document.createElement("input");
        box.type = "checkbox";
        box.addEventListener("change", () => {
          this.commitRow(target, row.id, box.checked ? 1 : 0);
        });
        const label = window.document.createElement("label");
        label.className = "property-check";
        label.append(box, row.text);
        value.append(label);
        return { row, control: box };
      }
      case "number":
        return this.makeNumber(target, row, value);
      case "color":
        return this.makeColor(target, row, value);
      case "button": {
        const button = window.document.createElement("button");
        button.type = "button";
        button.addEventListener("click", () => {
          this.commitRow(target, row.id, 0);
        });
        value.append(button);
        return { row, control: button };
      }
      case "text":
      case "problem":
        break;
    }
    const text = window.document.createElement("span");
    text.className = "property-text";
    value.append(text);
    return { row, control: value, text };
  }
  // A name or formula: typing marks it, so a refresh keeps the text until it is committed or put back
  makeField(target, row, value) {
    const lines = row.kind === "longText";
    let field;
    if (lines) {
      field = window.document.createElement("textarea");
      field.rows = 3;
      field.wrap = "off";
    } else {
      const input = window.document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      if (row.kind === "font") {
        input.placeholder = row.choices[0] ?? "";
      }
      field = input;
    }
    field.spellcheck = false;
    const refusal = window.document.createElement("div");
    refusal.className = "property-refusal";
    refusal.hidden = true;
    const control = { row, control: field, field, refusal };
    const formula = row.kind === "formula";
    if (formula) {
      const wand = window.document.createElement("button");
      wand.type = "button";
      wand.className = "property-wand";
      wand.title = STRINGS.suggestHint;
      wand.hidden = true;
      const icon = window.document.createElement("img");
      icon.src = WAND_ICON;
      icon.alt = STRINGS.suggestHint;
      wand.append(icon);
      wand.addEventListener("click", () => {
        if (this.suggest?.field === control.row.field && this.suggest.target === target) {
          this.closeSuggestions();
        } else {
          this.openSuggestions(target, control);
        }
      });
      const pair = window.document.createElement("div");
      pair.className = "property-formula";
      pair.append(field, wand);
      value.append(pair, refusal);
      control.wand = wand;
    } else {
      value.append(field, refusal);
    }
    const complete = (explicit) => {
      if (formula && field instanceof HTMLInputElement && !field.readOnly) {
        this.completer.update(field, /^\d+$/.test(target) ? Number(target) : void 0, explicit);
      }
    };
    field.addEventListener("input", () => {
      field.dataset.typed = "true";
      complete(false);
      if (lines) {
        this.events.noteText(target, field.value);
      }
    });
    field.addEventListener("keydown", (event) => {
      if (!(event instanceof KeyboardEvent)) {
        return;
      }
      if (formula && this.completer.handleKey(event)) {
        return;
      }
      if (formula && event.key === "ArrowDown" && event.altKey) {
        this.openSuggestions(target, control);
        event.preventDefault();
        return;
      }
      const suggest = this.suggest;
      if (formula && suggest?.field === row.field && suggest.target === target) {
        if (event.key === "Escape") {
          this.closeSuggestions();
          event.preventDefault();
          return;
        }
        if (suggest.list.handleKey(event)) {
          return;
        }
      }
      if (formula && event.key === " " && event.ctrlKey) {
        complete(true);
        event.preventDefault();
      } else if (event.key === "Enter" && (!lines || event.ctrlKey)) {
        this.commitField(target, control);
        event.preventDefault();
      } else if (event.key === "Escape") {
        this.putBack(control);
        event.preventDefault();
      }
    });
    field.addEventListener("blur", () => {
      this.completer.hide();
      this.commitField(target, control);
      if (lines) {
        this.events.noteText(void 0, "");
      }
    });
    return control;
  }
  // Each change commits, a run of them on one row being one undo step
  makeNumber(target, row, value) {
    const box = window.document.createElement("input");
    box.type = "number";
    box.min = String(row.min);
    box.max = String(row.max);
    box.step = String(row.step);
    box.addEventListener("change", () => {
      const number = box.valueAsNumber;
      if (Number.isNaN(number)) {
        this.fill(false);
        return;
      }
      this.commit(target, { row: row.id, number });
    });
    value.append(box);
    return { row, control: box };
  }
  // From the material, or its own colour, chosen beside the box
  makeColor(target, row, value) {
    const box = window.document.createElement("select");
    row.choices.forEach((choice, index) => {
      box.add(new Option(choice, String(index)));
    });
    const swatch = window.document.createElement("input");
    swatch.type = "color";
    swatch.className = "property-swatch";
    box.addEventListener("change", () => {
      this.commit(target, { row: row.id, text: box.value === "0" ? "" : swatch.value });
    });
    swatch.addEventListener("change", () => {
      this.commit(target, { row: row.id, text: swatch.value });
    });
    const pair = window.document.createElement("div");
    pair.className = "property-color";
    pair.append(box, swatch);
    value.append(pair);
    return { row, control: box, swatch };
  }
  // Shows the values in the rows built; a field typed in keeps its text
  fill(replaced) {
    const locked = this.current.locked;
    for (const [index, control] of this.controls.entries()) {
      const row = this.current.rows[index];
      if (row === void 0) {
        continue;
      }
      control.row = row;
      const { field, text } = control;
      if (field !== void 0) {
        if (replaced || field.dataset.typed !== "true") {
          this.setFieldText(control, row.text);
        }
        field.readOnly = locked;
        if (control.wand !== void 0) {
          control.wand.hidden = !row.suggest || locked;
        }
      } else if (text !== void 0) {
        text.textContent = row.text;
        text.title = row.text;
        if (row.kind === "problem") {
          text.hidden = row.text === "";
        }
      } else if (control.swatch !== void 0 && control.control instanceof HTMLSelectElement) {
        control.control.value = row.text === "" ? "0" : "1";
        control.swatch.value = colorValue(row.color);
        control.swatch.disabled = locked;
      } else if (control.control instanceof HTMLSelectElement) {
        control.control.value = String(row.choice);
      } else if (control.control instanceof HTMLInputElement && row.kind === "number") {
        if (window.document.activeElement !== control.control) {
          control.control.value = row.value.toFixed(row.decimals);
        }
      } else if (control.control instanceof HTMLInputElement) {
        control.control.checked = row.checked;
      } else if (control.control instanceof HTMLButtonElement) {
        control.control.textContent = row.text;
      }
      if ((control.control instanceof HTMLSelectElement || control.control instanceof HTMLButtonElement || control.control instanceof HTMLInputElement && control.field === void 0) && row.id !== LOCKED_ROW) {
        control.control.disabled = locked || !row.enabled;
      }
    }
  }
  openSuggestions(target, control) {
    if (!control.row.suggest || this.current.locked || control.cell === void 0) {
      return;
    }
    this.closeSuggestions();
    this.completer.hide();
    const field = control.row.field;
    const list = new FormulaSuggestList({
      choose: (suggestion) => {
        this.takeSuggestion(target, field, suggestion);
      },
      hover: (suggestion) => {
        this.previews.push(suggestion);
      },
      view: (ids) => {
        if (this.suggest?.list === list) {
          this.events.suggestObjects(ids);
        }
      }
    });
    this.suggest = { target, field, list };
    this.placeSuggestions();
    this.events.suggestChanged(target, field);
    this.suggestions.push(0);
  }
  closeSuggestions() {
    if (this.suggest === void 0) {
      return;
    }
    this.suggest.list.element.remove();
    this.suggest = void 0;
    this.suggestions.clear();
    this.previews.clear();
    this.events.suggestPreview(void 0);
    this.events.suggestObjects([]);
    this.events.suggestChanged("", "");
  }
  // Under the row and its refusal, across both columns
  placeSuggestions() {
    const suggest = this.suggest;
    const control = this.controls.find((each) => each.row.kind === "formula" && each.row.field === suggest?.field);
    if (suggest === void 0 || control?.cell === void 0 || !control.row.suggest || this.current.locked) {
      return false;
    }
    if (suggest.list.element.previousElementSibling !== control.cell) {
      control.cell.after(suggest.list.element);
    }
    return true;
  }
  // After the rows are shown again: the list stays under its row, with its
  // formulas worked out again, or closes when the row has gone
  followSuggestions() {
    if (this.suggest === void 0) {
      return;
    }
    if (this.suggest.target !== this.current.id || !this.placeSuggestions()) {
      this.closeSuggestions();
      return;
    }
    this.suggestions.push(0);
  }
  async loadSuggestions() {
    const suggest = this.suggest;
    if (suggest === void 0) {
      return;
    }
    let answer;
    try {
      answer = await this.document.read("editor_suggest", { ...targetParams2(suggest.target), field: suggest.field });
    } catch (error) {
      if (error instanceof EngineError && this.suggest === suggest) {
        this.closeSuggestions();
        return;
      }
      throw error;
    }
    if (this.suggest === suggest) {
      suggest.list.show(answer);
    }
  }
  async loadPreview(suggestion) {
    const suggest = this.suggest;
    if (suggest === void 0 || suggestion === void 0) {
      this.events.suggestPreview(void 0);
      return;
    }
    const answer = await this.document.read("editor_suggest_preview", {
      ...targetParams2(suggest.target),
      field: suggest.field,
      text: suggestion.text,
      value: suggestion.value
    });
    if (this.suggest === suggest) {
      this.events.suggestPreview(parsePreview(answer));
    }
  }
  // Closed before the commit, which makes the field a formula
  takeSuggestion(target, field, suggestion) {
    this.closeSuggestions();
    const control = this.controls.find((each) => each.row.kind === "formula" && each.row.field === field);
    this.document.call("editor_property_set", { ...targetParams2(target), field, text: suggestion.text }).then((answer) => {
      if (booleanField(answer, "done") !== true) {
        this.events.message(stringField(answer, "reason") ?? "");
      } else if (control !== void 0) {
        this.setFieldText(control, suggestion.text);
      }
      return void 0;
    }).catch((error) => {
      this.events.failed(error);
    });
  }
  setFieldText(control, text) {
    if (control.field === void 0) {
      return;
    }
    control.field.value = text;
    delete control.field.dataset.typed;
    this.showRefusal(control, "");
  }
  showRefusal(control, reason) {
    if (control.refusal === void 0 || control.field === void 0) {
      return;
    }
    control.refusal.textContent = reason;
    control.refusal.hidden = reason === "";
    control.field.classList.toggle("refused", reason !== "");
  }
  putBack(control) {
    this.completer.hide();
    this.setFieldText(control, control.row.text);
    control.field?.select();
    if (control.row.kind === "longText") {
      this.events.noteText(void 0, "");
    }
  }
  commitField(target, control) {
    const field = control.field;
    if (field === void 0 || field.dataset.typed !== "true" || field.readOnly) {
      return;
    }
    if (field.value === control.row.text) {
      this.setFieldText(control, field.value);
      return;
    }
    const text = field.value;
    const params = { ...targetParams2(target), text };
    if (control.row.kind === "formula") {
      params.field = control.row.field;
    } else {
      params.row = control.row.id;
    }
    this.document.call("editor_property_set", params).then((answer) => {
      if (booleanField(answer, "done") === true) {
        if (field.value === text) {
          delete field.dataset.typed;
          if (control.row.kind === "longText") {
            this.events.noteText(void 0, "");
          }
        }
        this.showRefusal(control, "");
        this.reload(false);
      } else {
        this.refused(control, text, answer);
      }
      return void 0;
    }).catch((error) => {
      this.events.failed(error);
    });
  }
  // The text stays to be fixed, with the caret where the problem is
  refused(control, text, answer) {
    const field = control.field;
    if (field === void 0 || !field.isConnected) {
      this.events.message(stringField(answer, "reason") ?? "");
      return;
    }
    field.value = text;
    field.dataset.typed = "true";
    this.showRefusal(control, stringField(answer, "reason") ?? "");
    const at = numberField(answer, "errorPos") ?? 0;
    if (at > 0 && window.document.activeElement === field) {
      field.setSelectionRange(at - 1, at - 1);
    }
  }
  // A choice. The grainline between two points waits for both points: until
  // then the rows to choose them in are only enabled here.
  choose(target, row, value) {
    const grainPoints = () => [this.choiceOf(GRAIN_FROM_ROW), this.choiceOf(GRAIN_TO_ROW)];
    const onPoints = this.rowOf(GRAIN_ROW)?.choice === GRAIN_POINTS;
    if (row === GRAIN_ROW && value === GRAIN_POINTS && !onPoints) {
      this.enable(GRAIN_FROM_ROW);
      this.enable(GRAIN_TO_ROW);
      const [from, to] = grainPoints();
      if (from > 0 && to > 0) {
        this.commit(target, { row, value, from, to });
      }
      return;
    }
    if ((row === GRAIN_FROM_ROW || row === GRAIN_TO_ROW) && !onPoints) {
      const [from, to] = grainPoints();
      if (this.choiceOf(GRAIN_ROW) === GRAIN_POINTS && from > 0 && to > 0) {
        this.commit(target, { row: GRAIN_ROW, value: GRAIN_POINTS, from, to });
      }
      return;
    }
    this.commitRow(target, row, value);
  }
  rowOf(id) {
    return this.current.rows.find((row) => row.id === id);
  }
  // What a choice row's box shows, which may not be committed yet
  choiceOf(id) {
    const control = this.controls.find((each) => each.row.id === id)?.control;
    return control instanceof HTMLSelectElement ? Number(control.value) : -1;
  }
  enable(id) {
    const control = this.controls.find((each) => each.row.id === id)?.control;
    if (control instanceof HTMLSelectElement && !this.current.locked) {
      control.disabled = false;
    }
  }
  // A choice, box or button
  commitRow(target, row, value) {
    if (row === OWN_ALLOWANCE_ROW) {
      this.fieldsBeforeAllowance = new Set(
        this.controls.filter((each) => each.row.kind === "formula").map((each) => each.row.field)
      );
    }
    this.commit(target, { row, value });
  }
  // Refused, the rows go back to what the object has, and the reason is said
  commit(target, params) {
    this.document.call("editor_property_set", { ...targetParams2(target), ...params }).then((answer) => {
      if (booleanField(answer, "done") !== true) {
        this.fieldsBeforeAllowance = void 0;
        this.events.message(stringField(answer, "reason") ?? "");
        this.fill(false);
      }
      return void 0;
    }).catch((error) => {
      this.events.failed(error);
    });
  }
};

// src/ui/ruler.ts
var LABELLED_SHARE = 0.9;
var MIDDLE_SHARE = 0.45;
var MINOR_SHARE = 0.25;
var MIN_MINOR_PIXELS = 2;
var LABEL_GAP = 2;
var FONT = "11px system-ui, sans-serif";
var TICK_COLOUR = "rgb(110, 108, 104)";
var TEXT_COLOUR = "rgb(48, 48, 52)";
var CURSOR_COLOUR = "rgb(214, 54, 40)";
var CanvasRulers = class {
  host;
  corner;
  top;
  left;
  view = new ViewTransform();
  unit = "mm";
  pointer;
  frame = 0;
  // Adds the rulers and corner to host, which lays them out round the canvas
  constructor(host) {
    this.host = host;
    this.corner = document.createElement("div");
    this.corner.className = "ruler-corner";
    this.top = document.createElement("canvas");
    this.top.className = "ruler ruler-top";
    this.left = document.createElement("canvas");
    this.left.className = "ruler ruler-left";
    host.prepend(this.corner, this.top, this.left);
    this.corner.textContent = this.unit;
    const resizer = new ResizeObserver(() => {
      this.repaint();
    });
    resizer.observe(this.top);
    resizer.observe(this.left);
  }
  get shown() {
    return !this.host.classList.contains("no-rulers");
  }
  set shown(shown) {
    this.host.classList.toggle("no-rulers", !shown);
    this.repaint();
  }
  // The canvas's view, which moves the ticks, and the pattern's unit
  showView(view, unit) {
    if (view.scale === this.view.scale && view.originX === this.view.originX && view.originY === this.view.originY && unit === this.unit) {
      return;
    }
    this.view.scale = view.scale;
    this.view.originX = view.originX;
    this.view.originY = view.originY;
    if (unit !== this.unit) {
      this.unit = unit;
      this.corner.textContent = unit;
    }
    this.repaint();
  }
  // The pointer on the canvas, in model millimetres, or undefined once it leaves
  showPointer(pointer) {
    if (pointer?.x === this.pointer?.x && pointer?.y === this.pointer?.y) {
      return;
    }
    this.pointer = pointer;
    this.repaint();
  }
  repaint() {
    if (this.frame !== 0 || !this.shown) {
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint(this.top, false);
      this.paint(this.left, true);
    });
  }
  paint(ruler, vertical) {
    const width = ruler.clientWidth;
    const height = ruler.clientHeight;
    const ratio = window.devicePixelRatio;
    ruler.width = Math.round(width * ratio);
    ruler.height = Math.round(height * ratio);
    const context = ruler.getContext("2d");
    if (context === null) {
      return;
    }
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const thickness = vertical ? width : height;
    const length = vertical ? height : width;
    const labelled = rulerSpacing(this.view.scale * MILLIMETRES_PER_UNIT[this.unit], this.unit).labelled;
    context.font = FONT;
    context.textBaseline = "top";
    context.lineWidth = 1;
    context.strokeStyle = TICK_COLOUR;
    context.fillStyle = TEXT_COLOUR;
    context.beginPath();
    for (const tick of rulerTicks(this.view, vertical, length, this.unit)) {
      const along = Math.round(tick.position) + 0.5;
      const tickLength = tick.kind === "labelled" ? Math.round(thickness * LABELLED_SHARE) : tick.kind === "middle" ? Math.round(thickness * MIDDLE_SHARE) : Math.max(Math.round(thickness * MINOR_SHARE), MIN_MINOR_PIXELS);
      if (vertical) {
        context.moveTo(thickness - tickLength, along);
        context.lineTo(thickness, along);
      } else {
        context.moveTo(along, thickness - tickLength);
        context.lineTo(along, thickness);
      }
      if (tick.kind === "labelled") {
        this.drawLabel(context, rulerLabel(tick.value, labelled), Math.round(tick.position), vertical);
      }
    }
    context.stroke();
    if (this.pointer !== void 0) {
      const at = this.view.toScreen(this.pointer);
      const along = Math.round(vertical ? at.y : at.x) + 0.5;
      context.strokeStyle = CURSOR_COLOUR;
      context.beginPath();
      if (vertical) {
        context.moveTo(0, along);
        context.lineTo(width, along);
      } else {
        context.moveTo(along, 0);
        context.lineTo(along, height);
      }
      context.stroke();
    }
  }
  // A number just past its tick: to the right on the top ruler; on the left
  // ruler turned to read upwards, below the tick, as values grow downwards
  drawLabel(context, label, position, vertical) {
    if (!vertical) {
      context.fillText(label, position + LABEL_GAP, 0);
      return;
    }
    context.save();
    context.translate(0, position + LABEL_GAP + context.measureText(label).width);
    context.rotate(-Math.PI / 2);
    context.fillText(label, 0, 0);
    context.restore();
  }
};

// src/ui/sideTabs.ts
var SideTabs = class {
  element;
  column;
  toggle;
  // The tabs kept at the foot of the column
  foot;
  page;
  titleIcon;
  titleText;
  body;
  sections = [];
  openKey = "";
  folded;
  constructor(element2, folded) {
    this.element = element2;
    this.folded = folded;
    this.element.classList.add("side-tabs");
    const rail = document.createElement("div");
    rail.className = "side-rail";
    this.toggle = document.createElement("button");
    this.toggle.type = "button";
    const toggleIcon = document.createElement("img");
    toggleIcon.src = "icons/layout-sidebar-right.svg";
    toggleIcon.alt = "";
    this.toggle.append(toggleIcon);
    this.toggle.addEventListener("click", () => {
      this.setFolded(!this.folded);
    });
    this.column = document.createElement("div");
    this.column.className = "side-column";
    this.column.setAttribute("role", "tablist");
    this.column.setAttribute("aria-orientation", "vertical");
    this.foot = document.createElement("div");
    this.foot.className = "side-foot";
    this.column.append(this.foot);
    this.page = document.createElement("div");
    this.page.className = "side-page";
    this.page.id = `${element2.id}-page`;
    this.toggle.setAttribute("aria-controls", this.page.id);
    const title = document.createElement("div");
    title.className = "side-title";
    this.titleIcon = document.createElement("img");
    this.titleIcon.alt = "";
    this.titleText = document.createElement("span");
    title.append(this.titleIcon, this.titleText);
    this.body = document.createElement("div");
    this.body.className = "side-body";
    this.page.append(title, this.body);
    rail.append(this.toggle, this.column);
    this.element.append(rail, this.page);
    this.setFolded(folded);
    this.column.addEventListener("keydown", (event) => {
      this.columnKey(event);
    });
  }
  // A new tab, after the others or, atFoot, at the foot of the column
  addSection(key, caption, icon, content, atFoot = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = caption;
    button.setAttribute("role", "tab");
    button.dataset.tab = key;
    const image = document.createElement("img");
    image.src = `icons/${icon}.svg`;
    image.alt = caption;
    const badge = document.createElement("span");
    badge.className = "side-badge";
    badge.hidden = true;
    button.append(image, badge);
    button.addEventListener("click", () => {
      if (key === this.openKey && !this.folded) {
        this.setFolded(true);
      } else {
        this.open(key);
      }
    });
    if (atFoot) {
      this.foot.append(button);
    } else {
      this.column.insertBefore(button, this.foot);
    }
    content.element.hidden = true;
    this.body.append(content.element);
    const section = { key, caption, icon, button, badge, content };
    this.sections.push(section);
    if (this.openKey === "") {
      this.choose(section, this.folded);
    } else {
      button.setAttribute("aria-selected", "false");
    }
  }
  open(key) {
    const section = this.sections.find((each) => each.key === key);
    if (section === void 0) {
      return;
    }
    this.choose(section, false);
  }
  choose(section, folded) {
    this.openKey = section.key;
    this.titleIcon.src = `icons/${section.icon}.svg`;
    this.titleText.textContent = section.caption;
    this.setFolded(folded);
  }
  // The tab's name, on its icon's tooltip and its title while open
  setCaption(key, caption) {
    const section = this.sections.find((each) => each.key === key);
    if (section === void 0) {
      return;
    }
    section.caption = caption;
    section.button.title = caption;
    if (key === this.openKey) {
      this.titleText.textContent = caption;
    }
  }
  // A count on the tab's icon, such as how many problems there are; none at 0
  setCount(key, count) {
    const section = this.sections.find((each) => each.key === key);
    if (section === void 0) {
      return;
    }
    section.badge.textContent = String(count);
    section.badge.hidden = count <= 0;
  }
  get openTab() {
    return this.openKey;
  }
  setFolded(folded) {
    this.folded = folded;
    this.page.hidden = folded;
    this.element.classList.toggle("folded", folded);
    this.toggle.title = folded ? STRINGS.showSidePanel : STRINGS.hideSidePanel;
    this.toggle.setAttribute("aria-label", this.toggle.title);
    this.toggle.setAttribute("aria-expanded", String(!folded));
    for (const section of this.sections) {
      const shown = !folded && section.key === this.openKey;
      section.button.classList.toggle("chosen", section.key === this.openKey);
      section.button.setAttribute("aria-selected", String(shown));
      section.content.element.hidden = !shown;
      section.content.setShown(shown);
    }
  }
  // Up and Down move along the icons, Enter and Space open the one focused, as the button does
  columnKey(event) {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step === 0) {
      return;
    }
    const buttons = [...this.column.querySelectorAll("button")];
    const index = buttons.findIndex((button) => button === document.activeElement);
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
    event.preventDefault();
  }
};

// src/ui/variablesPanel.ts
var COLUMNS2 = ["name", "formula", "value", "description"];
var NAME_COLUMN = 0;
var VariablesPanel = class extends ListPanel {
  constructor(document2, events) {
    super(document2, events, [
      { caption: STRINGS.columnName, width: 110 },
      { caption: STRINGS.columnFormula, width: 150 },
      { caption: STRINGS.columnValue, width: 70 },
      { caption: STRINGS.columnDescription, width: 200 }
    ]);
    this.setEditableColumns([true, true, false, true], [false, true, false, false]);
    const buttons = window.document.createElement("div");
    buttons.className = "list-buttons";
    const add = window.document.createElement("button");
    add.type = "button";
    add.textContent = STRINGS.variablesAdd;
    add.addEventListener("click", () => {
      this.addVariable().catch((error) => {
        this.report(error);
      });
    });
    const remove = window.document.createElement("button");
    remove.type = "button";
    remove.textContent = STRINGS.variablesDelete;
    remove.addEventListener("click", () => {
      this.deleteRequested();
    });
    const importButton = window.document.createElement("button");
    importButton.type = "button";
    importButton.textContent = STRINGS.variablesImport;
    importButton.title = STRINGS.variablesImportHint;
    importButton.addEventListener("click", () => {
      events.import();
    });
    buttons.append(add, remove, importButton);
    this.element.append(buttons);
  }
  async buildRows(search) {
    const answer = await this.document.read("editor_list_variables", { search });
    return recordsField(answer, "rows").map((row) => ({
      key: idField(row, "id") ?? "",
      state: stateField(row),
      cells: ["name", "formula", "value", "description"].map((name) => stringField(row, name) ?? "")
    }));
  }
  async commitCell(key, column, text) {
    const answer = await this.document.call("editor_variable_set", {
      id: Number(key),
      column: COLUMNS2[column],
      text
    });
    return { done: booleanField(answer, "done") === true, reason: stringField(answer, "reason") ?? "" };
  }
  deleteRequested() {
    const key = this.selection[0];
    if (key === void 0) {
      return;
    }
    this.document.call("editor_variable_delete", { id: Number(key) }).then(() => {
      this.showSelection([]);
      this.events.select([]);
      return void 0;
    }).catch((error) => {
      this.report(error);
    });
  }
  // The new row is there once the rows come back after the change, and its name is opened to type
  async addVariable() {
    const answer = await this.document.call("editor_variable_add");
    const key = idField(answer, "id");
    await this.rowsLoaded();
    if (key !== void 0) {
      this.focusCell(key, NAME_COLUMN, true);
    }
  }
};

// src/design/main.ts
var WORK_PATTERN = "pattern";
var WORK_MEASUREMENTS = "measurements";
var ICONS = {
  open: "folder-open",
  measurements: "ruler-measure",
  save: "device-floppy",
  saveAs: "file-pencil",
  exportDraft: "file-type-svg",
  importStamp: "file-import",
  print: "printer",
  undo: "arrow-back-up",
  redo: "arrow-forward-up",
  delete: "trash",
  cut: "cut",
  copy: "copy",
  paste: "clipboard",
  fit: "zoom-scan",
  rulers: "ruler-2",
  dependents: "sitemap",
  // The side panel's tabs
  propertiesTab: "adjustments-horizontal",
  objectsTab: "list-tree",
  variablesTab: "variable",
  measurementsTab: "ruler-measure",
  featuresTab: "components",
  materialsTab: "texture",
  garmentTab: "shirt",
  problemsTab: "alert-triangle"
};
var DEFAULT_FILE_NAME = "pattern.sloper";
var NO_SUBJECT = { kind: "none" };
function parseSubject(problem) {
  const kind = stringField(problem, "kind");
  const id = numberField(problem, "id");
  if ((kind === "object" || kind === "variable") && id !== void 0) {
    return { kind, id: String(id) };
  }
  const key = stringField(problem, "key");
  if (kind === "measurement" && key !== void 0) {
    return { kind, key };
  }
  return NO_SUBJECT;
}
function element(id, type) {
  const found = document.getElementById(id);
  if (!(found instanceof type)) {
    throw new Error(`the page has no #${id}`);
  }
  return found;
}
var status = element("status", HTMLElement);
var toolbar = element("toolbar", HTMLElement);
var toolsBar = element("tools", HTMLElement);
var openInput = element("open-input", HTMLInputElement);
var measurementsInput = element("measurements-input", HTMLInputElement);
var importInput = element("import-input", HTMLInputElement);
var stampInput = element("stamp-input", HTMLInputElement);
var MAX_SVG_BYTES = 8 * 1024 * 1024;
function showMessage(text) {
  status.textContent = text;
}
function showActions(text, actions) {
  status.replaceChildren(text);
  for (const [caption, action] of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = caption;
    button.addEventListener("click", action);
    status.append(" ", button);
  }
}
function showFailure(error) {
  showMessage(STRINGS.failed(error instanceof Error ? error.message : String(error)));
  console.error(error);
}
function iconButton(icon, caption, hint, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.title = hint;
  const image = document.createElement("img");
  image.src = `icons/${icon}.svg`;
  image.alt = "";
  const label = document.createElement("span");
  label.textContent = caption;
  button.append(image, label);
  button.addEventListener("click", action);
  return button;
}
function isTextField(target) {
  return target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement || target instanceof HTMLElement && target.isContentEditable;
}
var DesignApp = class {
  document;
  tables;
  canvas;
  rulers;
  rulersButton;
  objects;
  variables;
  side;
  properties;
  features;
  materials;
  garment;
  problems;
  // The Problems tab's subjects by the keys it was given
  problemSubjects = /* @__PURE__ */ new Map();
  problemLoads;
  materialsDialog;
  printDialog;
  measurements;
  toolButtons = /* @__PURE__ */ new Map();
  undoButton;
  deleteButton;
  // Cut, Copy and Delete, which need a selection
  selectionButtons;
  // Changes the first selected point's type; needs a selection too
  pointTypeSelect;
  // The fragment last copied, and whether the browser let it onto the
  // clipboard; when it did not, Paste takes it from here
  copied = "";
  copiedToClipboard = false;
  redoButton;
  // The measurement file the open pattern names, while it has none
  wantedMeasurements = "";
  // Files in place, where the browser can; the pattern's file and its set's when opened so
  files = FileAccess.create();
  patternHandle;
  measurementsHandle;
  saving = false;
  // Unsaved work kept in the browser, and offered back once the tab that left it has closed
  autosave;
  constructor(engine, tables) {
    this.document = new PatternDocument(engine);
    this.tables = tables;
    const rulers = new CanvasRulers(element("canvas-host", HTMLElement));
    this.rulers = rulers;
    const deleteButton = iconButton(ICONS.delete, STRINGS.delete, STRINGS.deleteHint, () => {
      this.run(this.canvas.deleteSelection());
    });
    this.deleteButton = deleteButton;
    const shortcutOf = (command) => shortcutText(tables.shortcuts.get(command) ?? "");
    const selectionButtons = [
      iconButton(ICONS.cut, STRINGS.cut, STRINGS.cutHint(shortcutOf("cut")), () => {
        this.run(this.copy(true));
      }),
      iconButton(ICONS.copy, STRINGS.copy, STRINGS.copyHint(shortcutOf("copy")), () => {
        this.run(this.copy(false));
      }),
      deleteButton
    ];
    for (const button of selectionButtons) {
      button.disabled = true;
    }
    this.selectionButtons = selectionButtons;
    const pointTypeSelect = this.pointTypeBox();
    this.pointTypeSelect = pointTypeSelect;
    const canvasElement = element("canvas", HTMLCanvasElement);
    this.canvas = new PatternCanvas(canvasElement, this.document, tables, {
      message: showMessage,
      selectionChanged: (ids) => {
        document.body.dataset.selection = ids.join(" ");
        for (const button of selectionButtons) {
          button.disabled = ids.length === 0;
        }
        pointTypeSelect.disabled = ids.length === 0;
        this.objects.showSelection(ids);
        this.properties.showSelection(ids);
        this.features.showSelection(ids);
        this.garment.showSelection(ids);
      },
      failed: showFailure,
      painted: (view, unit) => {
        rulers.showView(view, unit);
        this.garment.showCanvasView(view, canvasElement.clientWidth, canvasElement.clientHeight);
      },
      pointerAt: (model) => {
        rulers.showPointer(model);
      }
    });
    this.objects = new ObjectsPanel(this.document, {
      ...this.listEvents(),
      select: (keys) => {
        this.canvas.select([...keys]);
        this.run(this.canvas.revealSelection());
      },
      zoom: () => {
        this.run(this.canvas.zoomToSelection());
      },
      delete: () => {
        this.run(this.canvas.deleteSelection());
      }
    });
    this.properties = new PropertiesPanel(this.document, {
      message: showMessage,
      failed: showFailure,
      suggestChanged: (id, field) => {
        this.canvas.setFieldLock(id, field);
      },
      suggestPreview: (preview) => {
        this.canvas.showSuggestPreview(preview);
      },
      suggestObjects: (ids) => {
        this.canvas.showSuggestionObjects(ids);
      },
      noteText: (id, text) => {
        this.canvas.showNoteText(id, text);
      }
    });
    const side = new SideTabs(element("side", HTMLElement), window.matchMedia("(max-width: 640px)").matches);
    this.side = side;
    this.variables = new VariablesPanel(this.document, {
      ...this.listEvents(),
      import: () => {
        this.importVariables();
      }
    });
    side.addSection("properties", STRINGS.tabProperties, ICONS.propertiesTab, this.properties);
    side.addSection("objects", STRINGS.tabObjects, ICONS.objectsTab, this.objects);
    this.garment = new GarmentPanel(this.document, {
      hoverPiece: (id) => {
        this.canvas.showOutsideHover(id);
      },
      selectPiece: (id) => {
        this.canvas.select([id]);
      },
      message: showMessage,
      failed: showFailure
    });
    side.addSection("garment", STRINGS.tabGarment, ICONS.garmentTab, this.garment);
    side.addSection("variables", STRINGS.tabVariables, ICONS.variablesTab, this.variables);
    this.measurements = new MeasurementsPanel(this.document, this.listEvents());
    this.measurements.patternFileName = () => this.document.fileName;
    if (this.files !== void 0) {
      const files = this.files;
      let target;
      this.measurements.saver = {
        prepare: async (path, isNew) => {
          target = await this.measurementsTarget(files, path);
          if (target === void 0 || !await files.mayWrite(target)) {
            return void 0;
          }
          const recorded = isNew && this.patternHandle !== void 0 ? await files.pathBetween(this.patternHandle, target) : void 0;
          return recorded ?? (isNew ? target.name : path);
        },
        write: async (_path, text) => {
          if (target !== void 0 && await files.write(target, text)) {
            this.measurementsHandle = target;
          }
        }
      };
    }
    side.addSection("measurements", STRINGS.tabMeasurements, ICONS.measurementsTab, this.measurements);
    this.printDialog = new PrintDialog(this.document, {
      fileName: () => this.document.fileName || DEFAULT_FILE_NAME,
      message: showMessage,
      failed: showFailure
    });
    this.materialsDialog = new MaterialsDialog(this.document, {
      failed: showFailure,
      historyKey: (event) => this.matches(event, "undo") ? "undo" : this.matches(event, "redo") ? "redo" : void 0
    });
    this.materials = new MaterialsPanel(this.document, {
      edit: (index) => {
        this.materialsDialog.open(index);
      },
      failed: showFailure
    });
    side.addSection("materials", STRINGS.tabMaterials, ICONS.materialsTab, this.materials);
    this.features = new FeaturesPanel(this.document, { message: showMessage, failed: showFailure });
    side.addSection("features", STRINGS.tabFeatures, ICONS.featuresTab, this.features);
    this.problems = new ProblemsPanel({
      choose: (key) => {
        this.showProblem(this.problemSubject(key));
      },
      hover: (key) => {
        const subject = this.problemSubject(key);
        this.canvas.showOutsideHover(subject.kind === "object" ? subject.id : "");
      },
      zoom: (key) => {
        if (this.problemSubject(key).kind === "object") {
          this.run(this.canvas.zoomToSelection());
        }
      }
    });
    this.problemLoads = new LatestOnly(async () => this.loadProblems(), showFailure);
    this.document.addListener((_document, changes) => {
      if (changes.has("pattern") || changes.has("objectsReplaced") || changes.has("measurements")) {
        this.problemLoads.push(0);
      }
    });
    this.problemLoads.push(0);
    side.addSection("problems", STRINGS.tabProblems, ICONS.problemsTab, this.problems, true);
    this.undoButton = iconButton(ICONS.undo, STRINGS.undo, STRINGS.undo, () => {
      this.run(this.document.undo());
    });
    this.redoButton = iconButton(ICONS.redo, STRINGS.redo, STRINGS.redo, () => {
      this.run(this.document.redo());
    });
    this.rulersButton = iconButton(ICONS.rulers, STRINGS.rulers, STRINGS.rulersHint(shortcutOf("rulers")), () => {
      this.toggleRulers();
    });
    this.rulersButton.classList.add("chosen");
    const dependents = iconButton(ICONS.dependents, STRINGS.dependents, STRINGS.dependentsHint, () => {
      const show = dependents.getAttribute("aria-pressed") !== "true";
      dependents.setAttribute("aria-pressed", String(show));
      dependents.classList.toggle("chosen", show);
      this.canvas.setDependents(show);
    });
    dependents.setAttribute("aria-pressed", "false");
    toolbar.append(
      iconButton(ICONS.open, STRINGS.open, STRINGS.openHint, () => {
        this.open();
      }),
      iconButton(ICONS.measurements, STRINGS.measurements, STRINGS.measurementsHint, () => {
        this.openMeasurements();
      }),
      iconButton(ICONS.save, STRINGS.save, this.files === void 0 ? STRINGS.saveHint : STRINGS.saveToFileHint, () => {
        this.run(this.save(false));
      }),
      ...this.files === void 0 ? [] : [
        iconButton(ICONS.saveAs, STRINGS.saveAs, STRINGS.saveAsHint, () => {
          this.run(this.save(true));
        })
      ],
      this.undoButton,
      this.redoButton,
      ...this.selectionButtons.slice(0, 2),
      iconButton(ICONS.paste, STRINGS.paste, STRINGS.pasteHint(shortcutOf("paste")), () => {
        this.run(this.pasteFromButton());
      }),
      this.deleteButton,
      iconButton(ICONS.importStamp, STRINGS.importStamp, STRINGS.importStamp, () => {
        stampInput.click();
      }),
      iconButton(ICONS.exportDraft, STRINGS.exportDraft, STRINGS.exportDraftHint, () => {
        this.run(this.exportDraft());
      }),
      iconButton(ICONS.print, STRINGS.print, STRINGS.printHint, () => {
        this.printDialog.open();
      }),
      iconButton(ICONS.fit, STRINGS.fit, STRINGS.fitHint, () => {
        this.canvas.fitAll();
      }),
      this.rulersButton,
      dependents,
      this.exampleBox(),
      this.roleBox(),
      this.labelBox(),
      this.pointTypeSelect
    );
    for (const tool of tables.tools.filter((each) => this.canvas.hasTool(each.name))) {
      const button = iconButton(
        tool.icon,
        tool.caption,
        tool.keys === "" ? tool.caption : STRINGS.withShortcut(tool.caption, shortcutText(tool.keys)),
        () => {
          this.useTool(tool.name);
        }
      );
      this.toolButtons.set(tool.name, button);
      toolsBar.append(button);
    }
    openInput.addEventListener("change", () => {
      this.run(this.openFiles([...openInput.files ?? []].map((file) => ({ file, handle: void 0 }))));
      openInput.value = "";
    });
    importInput.addEventListener("change", () => {
      const file = importInput.files?.[0];
      if (file !== void 0) {
        this.run(this.importVariablesFrom(file));
      }
      importInput.value = "";
    });
    stampInput.addEventListener("change", () => {
      const file = stampInput.files?.[0];
      if (file !== void 0) {
        this.run(this.importStamp(file));
      }
      stampInput.value = "";
    });
    measurementsInput.addEventListener("change", () => {
      const file = measurementsInput.files?.[0];
      if (file !== void 0) {
        this.measurementsHandle = void 0;
        this.run(this.useMeasurements(file));
      }
      measurementsInput.value = "";
    });
    document.addEventListener("keydown", (event) => {
      this.keyDown(event);
    });
    document.addEventListener("paste", (event) => {
      if (document.querySelector("dialog[open]") !== null || isTextField(event.target)) {
        return;
      }
      event.preventDefault();
      this.run(this.paste(event.clipboardData?.getData("text/plain")));
    });
    document.addEventListener("keyup", (event) => {
      if (this.isShowLabelsKey(event)) {
        this.canvas.holdLabels(false);
      }
    });
    window.addEventListener("blur", () => {
      this.canvas.holdLabels(false);
    });
    this.document.addListener(() => {
      this.updateState();
    });
    this.autosave = new Autosave(
      "design",
      this.document,
      async () => {
        const snapshot = await this.document.read("editor_snapshot");
        const texts = /* @__PURE__ */ new Map([[WORK_PATTERN, stringField(snapshot, "text") ?? ""]]);
        const measurementsText = stringField(snapshot, "measurementsText");
        if (measurementsText !== void 0) {
          texts.set(WORK_MEASUREMENTS, measurementsText);
        }
        return texts;
      },
      () => ({
        fileName: this.document.fileName,
        handles: { [WORK_PATTERN]: this.patternHandle, [WORK_MEASUREMENTS]: this.measurementsHandle }
      }),
      (kept) => {
        document.body.dataset.workKept = String(kept);
      }
    );
    this.useTool(SELECT_TOOL);
    this.updateState();
  }
  async start() {
    await this.document.refresh();
    this.updateState();
    this.autosave.start();
    keepOffline(toolbar, async () => this.autosave.flush(), showFailure).catch((error) => {
      console.warn("not kept for offline use", error);
    });
    await this.offerLeftOver();
  }
  // The newest work a closed tab left, to open again or drop; then the next
  async offerLeftOver() {
    const [work] = await this.autosave.leftOver();
    if (work === void 0) {
      return;
    }
    const name = work.fileName === "" ? STRINGS.untitled : work.fileName;
    showActions(STRINGS.workLeftOver(name, new Date(work.time).toLocaleString()), [
      [
        STRINGS.workOpen,
        () => {
          this.run(this.openWork(work));
        }
      ],
      [
        STRINGS.workDiscard,
        () => {
          this.run(
            this.autosave.discard(work).then(async () => {
              showMessage("");
              return this.offerLeftOver();
            })
          );
        }
      ]
    ]);
  }
  // Opens the work as it was, still to be saved, with the files it came from
  async openWork(work) {
    if (!this.mayDropChanges()) {
      return;
    }
    const texts = await this.autosave.texts(work);
    await this.openPattern(new File([texts.get(WORK_PATTERN) ?? ""], work.fileName), work.handles[WORK_PATTERN]);
    const measurementsText = texts.get(WORK_MEASUREMENTS);
    if (measurementsText !== void 0) {
      await this.document.call("use_measurements", { text: measurementsText });
      this.wantedMeasurements = "";
      this.measurementsHandle = work.handles[WORK_MEASUREMENTS];
    }
    this.document.fileName = work.fileName;
    await this.document.call("editor_mark_unsaved");
    await this.autosave.discard(work);
    showMessage(STRINGS.workOpened(work.fileName === "" ? STRINGS.untitled : work.fileName));
  }
  // Opening something else drops unsaved changes, kept only for this tab, so the user is asked first
  mayDropChanges() {
    return (!this.document.state.modified || window.confirm(STRINGS.discardChanges)) && this.mayDropMeasurementEdits();
  }
  // Edit > Copy or Cut: the fragment goes on the clipboard as text, so
  // another tab or the desktop app can paste it, and is kept here too
  async copy(cut) {
    const text = await this.canvas.copySelection(cut);
    if (text === "") {
      return;
    }
    this.copied = text;
    this.copiedToClipboard = false;
    try {
      await navigator.clipboard.writeText(text);
      this.copiedToClipboard = true;
    } catch {
    }
  }
  // The clipboard's text, unless the last copy never reached it
  async paste(clipboardText) {
    const text = clipboardText !== void 0 && clipboardText !== "" && (this.copiedToClipboard || this.copied === "") ? clipboardText : this.copied;
    if (text === "") {
      showMessage(STRINGS.nothingToPaste);
      return;
    }
    await this.canvas.paste(text);
  }
  // The Paste button has no paste event, so reads the clipboard itself, which the browser may refuse
  async pasteFromButton() {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = void 0;
    }
    await this.paste(text);
  }
  run(pending) {
    pending.catch((error) => {
      if (error instanceof EngineError) {
        showMessage(error.message);
      } else {
        showFailure(error);
      }
    });
  }
  open() {
    if (!this.mayDropChanges()) {
      return;
    }
    const files = this.files;
    if (files === void 0) {
      openInput.click();
      return;
    }
    this.run(
      files.openPattern(this.patternHandle).then(
        async (handles) => this.openFiles(await Promise.all(handles.map(async (handle) => ({ file: await handle.getFile(), handle }))))
      )
    );
  }
  // The Variables tab's Import…: another pattern's variables, from a file the user chooses
  importVariables() {
    const files = this.files;
    if (files === void 0) {
      importInput.click();
      return;
    }
    this.run(
      files.openOtherPattern(this.patternHandle).then(async (handle) => {
        if (handle !== void 0) {
          await this.importVariablesFrom(await handle.getFile());
        }
        return void 0;
      })
    );
  }
  // As the desktop, the new variables are chosen in the tab, and a variable
  // kept or nothing imported is said in a dialog as well as the status bar
  async importVariablesFrom(file) {
    const answer = await this.document.call("editor_variable_import", { text: await file.text(), fileName: file.name });
    const message = stringField(answer, "message") ?? "";
    showMessage(message);
    const added = idsField(answer, "added");
    if (added.length > 0) {
      this.side.open("variables");
      this.variables.showSelection(added);
    }
    if (booleanField(answer, "done") !== true || booleanField(answer, "warning") === true) {
      window.alert(message);
    }
  }
  async importStamp(file) {
    if (file.size > MAX_SVG_BYTES) {
      showMessage(STRINGS.stampTooLarge(MAX_SVG_BYTES / (1024 * 1024)));
      return;
    }
    const generation = this.document.state.generation;
    const svg = await file.text();
    if (this.document.state.generation !== generation) {
      return;
    }
    const answer = await this.canvas.importStamp(svg, file.name);
    if (answer === void 0 || booleanField(answer, "done") !== true) {
      return;
    }
    showMessage(STRINGS.stampAdded(file.name));
    const warnings = stringsField(answer, "warnings") ?? [];
    if (warnings.length > 0) {
      window.alert(STRINGS.stampWarnings(warnings));
    }
  }
  openMeasurements() {
    if (!this.mayDropMeasurementEdits()) {
      return;
    }
    const files = this.files;
    if (files === void 0) {
      measurementsInput.click();
      return;
    }
    this.run(
      files.openMeasurements(this.patternHandle ?? this.measurementsHandle).then(async (handle) => {
        if (handle !== void 0) {
          await this.useMeasurementsFile(files, handle);
        }
        return void 0;
      })
    );
  }
  // Recorded by its path from the pattern when a granted folder holds both, else by its name
  async useMeasurementsFile(files, handle) {
    const path = this.patternHandle === void 0 ? void 0 : await files.pathBetween(this.patternHandle, handle);
    await this.useMeasurements(await handle.getFile(), path);
    this.measurementsHandle = handle;
  }
  // The set's file to write: the one it came from, else the one the pattern
  // names in a granted folder, else one the user chooses
  async measurementsTarget(files, path) {
    if (this.measurementsHandle !== void 0) {
      return this.measurementsHandle;
    }
    if (this.patternHandle !== void 0) {
      const found = await files.findBeside(this.patternHandle, path, true);
      if (found.file !== void 0) {
        return found.file;
      }
    }
    return files.chooseSave(baseName(path), "measurements", this.patternHandle);
  }
  // Looks in the granted folders, asking leave to read them, then has the
  // user choose the folder that holds the pattern and its measurements
  async findMeasurements() {
    const files = this.files;
    const pattern = this.patternHandle;
    const wanted = this.wantedMeasurements;
    if (files === void 0 || pattern === void 0 || wanted === "") {
      return;
    }
    let found = await files.findBeside(pattern, wanted, true);
    if (found.file === void 0 && found.needsLeave === void 0) {
      if (await files.grantFolder(pattern) === void 0) {
        this.offerFind(wanted);
        return;
      }
      found = await files.findBeside(pattern, wanted, false);
    }
    if (found.file === void 0) {
      showMessage(STRINGS.needsMeasurements(wanted));
    } else if (this.patternHandle === pattern) {
      await this.useMeasurementsFile(files, found.file);
    }
  }
  offerFind(wanted) {
    showActions(STRINGS.findMeasurements(wanted), [
      [
        STRINGS.findMeasurementsButton,
        () => {
          this.run(this.findMeasurements());
        }
      ]
    ]);
  }
  // Another pattern or set drops the measurement edits not saved, so the user is asked first
  mayDropMeasurementEdits() {
    return !this.measurements.hasPending || window.confirm(STRINGS.discardMeasurementEdits);
  }
  // The pattern's problems in full (editor_problems), each keyed by what it is about
  async loadProblems() {
    const generation = this.document.state.generation;
    const answer = await this.document.read("editor_problems");
    if (generation !== this.document.state.generation) return;
    this.problemSubjects = /* @__PURE__ */ new Map();
    const listed = recordsField(answer, "problems").map((problem) => {
      const subject = parseSubject(problem);
      const key = subject.kind === "none" ? "" : JSON.stringify(subject);
      this.problemSubjects.set(key, subject);
      return { key, text: stringField(problem, "text") ?? "", blocking: false };
    });
    this.canvas.showProblems(
      [...this.problemSubjects.values()].flatMap((subject) => subject.kind === "object" ? [subject.id] : [])
    );
    this.problems.setProblems(listed);
    this.side.setCount("problems", listed.length);
    this.side.setCaption(
      "problems",
      listed.length === 0 ? STRINGS.tabProblems : STRINGS.tabProblemsCount(listed.length)
    );
  }
  problemSubject(key) {
    return this.problemSubjects.get(key) ?? NO_SUBJECT;
  }
  // What a list tells the app; its rows' choices stay in the list unless a tab says otherwise
  // A problem with a measurement or variable is shown in its tab, and one with
  // an object on the canvas, the Problems tab staying open
  showProblem(subject) {
    switch (subject.kind) {
      case "measurement":
        this.side.open("measurements");
        this.measurements.chooseKeys([subject.key]);
        break;
      case "variable":
        this.side.open("variables");
        this.variables.chooseKeys([subject.id]);
        break;
      case "object":
        this.canvas.select([subject.id]);
        this.run(this.canvas.revealSelection());
        break;
      case "none":
        break;
    }
  }
  listEvents() {
    return {
      select: () => void 0,
      zoom: () => void 0,
      message: showMessage,
      failed: showFailure
    };
  }
  // The user guide's example patterns, fetched from the site as any page is
  exampleBox() {
    const box = document.createElement("select");
    box.id = "examples";
    box.title = STRINGS.examplesHint;
    box.add(new Option(STRINGS.examples, "", true, true));
    for (const [path, caption] of STRINGS.exampleCaptions) {
      box.add(new Option(caption, path));
    }
    box.addEventListener("change", () => {
      const path = box.value;
      box.value = "";
      if (path !== "" && this.mayDropChanges()) {
        this.run(this.openExample(path));
      }
    });
    return box;
  }
  // The example and the measurement file it names, from beside it on the site
  async openExample(path) {
    const address = new URL(`examples/${path}`, window.location.href);
    const pattern = await fetchExampleFile(address);
    if (pattern === void 0) {
      showMessage(STRINGS.exampleMissing(baseName(path)));
      return;
    }
    await this.openPattern(pattern, void 0);
    if (this.wantedMeasurements === "") {
      return;
    }
    const measurements = await fetchExampleFile(new URL(this.wantedMeasurements, address));
    if (measurements === void 0) {
      showMessage(STRINGS.needsMeasurements(this.wantedMeasurements));
    } else {
      await this.useMeasurements(measurements);
    }
  }
  // The role new edges get, as the desktop's role box
  roleBox() {
    const box = document.createElement("select");
    box.id = "role";
    box.title = STRINGS.drawRoleHint;
    for (const role of this.tables.roles.values()) {
      box.add(new Option(role.caption, role.name, false, role.name === this.canvas.drawRole));
    }
    box.addEventListener("change", () => {
      this.canvas.drawRole = box.value;
    });
    return box;
  }
  // Tools > Points > Change To on the desktop, as a box that goes back to
  // its caption once a type is chosen
  pointTypeBox() {
    const box = document.createElement("select");
    box.id = "point-type";
    box.title = STRINGS.changePointHint;
    box.disabled = true;
    box.add(new Option(STRINGS.changePointTo, "", true, true));
    for (const type of this.tables.pointTypes) {
      const option = new Option(type.caption, type.name);
      option.title = type.hint;
      box.add(option);
    }
    box.addEventListener("change", () => {
      const type = box.value;
      box.value = "";
      if (type !== "") {
        this.run(this.canvas.convertPoint(type));
      }
    });
    return box;
  }
  // Which objects are labelled, as the desktop's Labels menu
  labelBox() {
    const box = document.createElement("select");
    box.id = "labels";
    box.title = STRINGS.labelsHint;
    const captions = {
      contextual: STRINGS.labelsContextual,
      all: STRINGS.labelsAll(shortcutText(this.tables.shortcuts.get("showLabels") ?? "")),
      none: STRINGS.labelsNone
    };
    for (const mode of LABEL_MODES) {
      box.add(new Option(captions[mode], mode, false, mode === this.canvas.labels));
    }
    box.addEventListener("change", () => {
      this.canvas.labels = LABEL_MODES.find((mode) => mode === box.value) ?? "contextual";
    });
    return box;
  }
  useTool(name) {
    this.canvas.setTool(name);
    for (const [toolName, button] of this.toolButtons) {
      button.classList.toggle("chosen", toolName === name);
    }
  }
  updateState() {
    const state = this.document.state;
    this.undoButton.disabled = !state.canUndo;
    this.undoButton.title = state.canUndo ? STRINGS.undoStep(state.undo) : STRINGS.undo;
    this.redoButton.disabled = !state.canRedo;
    this.redoButton.title = state.canRedo ? STRINGS.redoStep(state.redo) : STRINGS.redo;
    const name = this.document.fileName === "" ? STRINGS.untitled : this.document.fileName;
    document.title = `${state.modified ? `${STRINGS.modifiedMark} ` : ""}${name} \u2014 ${STRINGS.appName}`;
    document.body.dataset.undo = state.undo;
    document.body.dataset.modified = String(state.modified);
  }
  // A pattern file, and its measurement file when it is among those chosen
  // or, with File System Access, in a granted folder that holds the pattern
  async openFiles(chosen) {
    const pattern = chosen.find((each) => each.file.name.toLowerCase().endsWith(PATTERN_EXTENSION));
    if (pattern === void 0) {
      if (chosen[0] !== void 0) {
        showMessage(STRINGS.notAPattern(chosen[0].file.name));
      }
      return;
    }
    await this.openPattern(pattern.file, pattern.handle);
    const wanted = this.wantedMeasurements;
    if (wanted === "") {
      return;
    }
    const measurements = chosen.find((each) => each.file.name === baseName(wanted));
    if (measurements !== void 0) {
      await this.useMeasurements(measurements.file);
      this.measurementsHandle = measurements.handle;
      return;
    }
    if (this.files === void 0 || pattern.handle === void 0) {
      showMessage(STRINGS.needsMeasurements(wanted));
      return;
    }
    const found = await this.files.findBeside(pattern.handle, wanted, false);
    if (found.file === void 0) {
      this.offerFind(wanted);
    } else {
      await this.useMeasurementsFile(this.files, found.file);
    }
  }
  // Opens the pattern, noting the measurement file it names, and the file it
  // came from when the browser gives it
  async openPattern(pattern, handle) {
    const answer = await this.document.call("open", { text: await pattern.text() });
    this.patternHandle = handle;
    this.measurementsHandle = void 0;
    this.document.fileName = pattern.name;
    this.updateState();
    showMessage(STRINGS.opened(pattern.name, numberField(answer, "objects") ?? 0));
    this.wantedMeasurements = stringField(answer, "measurementsFile") ?? "";
  }
  // The pattern keeps the file it names when this is it; another is recorded
  // by its path from the pattern when that is known, else beside the pattern
  async useMeasurements(file, path) {
    const params = { text: await file.text() };
    if (path !== void 0 && path !== this.wantedMeasurements) {
      params.file = path;
    } else if (path === void 0 && baseName(this.wantedMeasurements) !== file.name) {
      params.file = file.name;
    }
    await this.document.call("use_measurements", params);
    this.wantedMeasurements = "";
    showMessage(STRINGS.measurementsUsed(file.name));
  }
  // The draft as the canvas shows it, labels and all, as Export Draft SVG
  async exportDraft() {
    const name = `${(this.document.fileName || DEFAULT_FILE_NAME).replace(/\.[^.]*$/, "")}.svg`;
    const answer = await this.document.read("editor_export_draft", {
      labels: [...this.canvas.shownLabels],
      fileName: this.document.fileName
    });
    downloadText(name, stringField(answer, "text") ?? "", "image/svg+xml");
    showMessage(STRINGS.exportedDraft(name));
  }
  // Writes the pattern to its file, or one the user chooses for a new one or
  // with Save as; without File System Access it is downloaded, and the
  // browser asks where or puts it in Downloads
  async save(saveAs) {
    const name = this.document.fileName === "" ? DEFAULT_FILE_NAME : this.document.fileName;
    const files = this.files;
    if (files === void 0) {
      const answer = await this.document.call("save", { text: true });
      downloadText(name, stringField(answer, "text") ?? "");
      return;
    }
    if (this.saving) {
      return;
    }
    this.saving = true;
    const generation = this.document.state.generation;
    try {
      let handle = saveAs ? void 0 : this.patternHandle;
      if (handle !== void 0 && !await files.mayWrite(handle)) {
        showMessage(STRINGS.writeRefused(handle.name));
        return;
      }
      handle ??= await files.chooseSave(name, "pattern", this.patternHandle ?? this.measurementsHandle);
      if (handle === void 0 || this.document.state.generation !== generation) {
        return;
      }
      const snapshot = await this.document.read("editor_snapshot");
      const text = stringField(snapshot, "text");
      const revision = numberField(snapshot, "revision");
      if (text === void 0 || revision === void 0) {
        throw new Error("Missing pattern snapshot");
      }
      if (numberField(snapshot, "generation") !== generation) {
        return;
      }
      if (!await files.write(handle, text)) {
        showMessage(STRINGS.writeRefused(handle.name));
        return;
      }
      await this.document.call("editor_save_complete", { revision });
      if (this.document.state.generation === generation) {
        this.patternHandle = handle;
        this.document.fileName = handle.name;
        this.updateState();
        if (this.document.state.modified) {
          void this.autosave.flush();
        }
        showMessage(STRINGS.saved(handle.name));
      }
    } finally {
      this.saving = false;
    }
  }
  // Open, Save, Save as and Measurements work from anywhere, a field being
  // typed in committing first as it loses the focus
  fileKeyDown(event) {
    const command = ["open", "save", "saveAs", "openMeasurements"].find((name) => {
      const shortcut = parseShortcut(this.tables.shortcuts.get(name) ?? "");
      return shortcut !== void 0 && matchesShortcut(event, shortcut);
    });
    if (command === void 0) {
      return false;
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    switch (command) {
      case "open":
        this.open();
        break;
      case "openMeasurements":
        this.openMeasurements();
        break;
      default:
        this.run(this.save(command === "saveAs"));
    }
    return true;
  }
  // Shows or hides the rulers, as the desktop's View > Rulers; the button is chosen while they show
  toggleRulers() {
    this.rulers.shown = !this.rulers.shown;
    this.rulersButton.classList.toggle("chosen", this.rulers.shown);
  }
  isShowLabelsKey(event) {
    const shortcut = parseShortcut(this.tables.shortcuts.get("showLabels") ?? "");
    return shortcut !== void 0 && matchesShortcut(event, shortcut);
  }
  // Whether the key press is the command's shortcut, as the engine's tables give it
  matches(event, command) {
    const shortcut = parseShortcut(this.tables.shortcuts.get(command) ?? "");
    return shortcut !== void 0 && matchesShortcut(event, shortcut);
  }
  keyDown(event) {
    if (document.querySelector("dialog[open]") !== null) {
      return;
    }
    if (this.fileKeyDown(event)) {
      event.preventDefault();
      return;
    }
    if (isTextField(event.target)) {
      return;
    }
    const matches = (command) => this.matches(event, command);
    let handled = true;
    if (this.canvas.toolKeyDown(event)) {
    } else if (this.isShowLabelsKey(event)) {
      this.canvas.holdLabels(true);
    } else if (event.key === "Escape") {
      this.canvas.cancel();
    } else if ((event.key === "Delete" || event.key === "Backspace") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      this.run(this.canvas.deleteSelection());
    } else if (matches("undo")) {
      this.run(this.document.undo());
    } else if (matches("redo")) {
      this.run(this.document.redo());
    } else if (matches("fit")) {
      this.canvas.fitAll();
    } else if (matches("copy") || matches("cut")) {
      this.run(this.copy(matches("cut")));
    } else if (matches("rulers")) {
      this.toggleRulers();
    } else {
      const tool = this.tables.tools.find((each) => {
        const shortcut = parseShortcut(each.keys);
        return this.canvas.hasTool(each.name) && shortcut !== void 0 && matchesShortcut(event, shortcut);
      });
      if (tool === void 0) {
        handled = false;
      } else {
        this.useTool(tool.name);
      }
    }
    if (handled) {
      event.preventDefault();
    }
  }
};
async function main() {
  showMessage(STRINGS.loading);
  const { engine } = await Engine.start(
    new URL("./worker.js", import.meta.url),
    new URL("./engine_lib.wasm", import.meta.url)
  );
  const app = new DesignApp(engine, parseTables(await engine.call("editor_tables")));
  await app.start();
  document.body.dataset.ready = "true";
}
export { DesignApp, Engine, parseTables, showMessage, showFailure };