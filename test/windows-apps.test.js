const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { local, validate, tool } = require("../app/commands");
const {
  openWindowsApp,
  focusWindowsApp,
  safeAppQuery,
  matchStartApp,
  queryStartApps,
} = require("../app/windows-apps");

test("only Windows advertises and accepts these installed apps", () => {
  const names =
    tool.parameters.properties.steps.items.properties.text.description
      .split(": ")[1]
      .split(", ");
  for (const [label, name] of [
    ["Microsoft Edge", "edge"],
    ["WhatsApp", "whatsapp"],
    ["Microsoft Excel", "excel"],
    ["Word", "word"],
    ["Microsoft Teams", "teams"],
    ["VS Code", "vscode"],
    ["Visual Studio Code", "vscode"],
  ]) {
    const input = "Open up my " + label + " app";
    const step = { action: "open", text: name };
    assert.deepEqual(local(input, "en", "win32"), step);
    assert.deepEqual(local("open " + name, "en", "win32"), step);
    for (const platform of ["darwin", "linux"])
      assert.equal(local("open " + name, "en", platform), undefined);
    assert.equal(names.includes(name), process.platform === "win32");
    const proposed = [{ action: "open", text: label }];
    if (process.platform === "win32")
      assert.deepEqual(validate(proposed), [step]);
    else assert.throws(() => validate(proposed), /Unsupported app/);
  }
});

test("paths, extra arguments and Store IDs cannot become launch commands", async () => {
  for (const text of [
    "word /m",
    "edge https://example.org",
    "word and type hello",
    "excel.exe",
    "C:\\Apps\\Code.exe",
    "shell:AppsFolder\\other!App",
    "whatsapp:",
    "__proto__",
  ]) {
    assert.equal(local("open " + text, "en", "win32"), undefined);
    assert.throws(
      () => validate([{ action: "click" }, { action: "open", text }]),
      /Unsupported app/,
    );
    await assert.rejects(
      openWindowsApp(text, { run: assert.fail }),
      /Unsupported app/,
    );
  }
});

const env = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "D:\\Profile",
  SystemRoot: "C:\\Windows",
  PATH: "C:\\Other",
};
function launch(file, args = []) {
  return (actual, argv, options) => {
    assert.equal(actual, file);
    assert.deepEqual(argv, args);
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
}
test("Edge, Office and VS Code use fixed executable paths with no arguments", async () => {
  for (const [name, file] of [
    [
      "edge",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ],
    [
      "word",
      "C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE",
    ],
    ["excel", "C:\\Program Files (x86)\\Microsoft Office\\Office16\\EXCEL.EXE"],
    ["vscode", "D:\\Profile\\Programs\\Microsoft VS Code\\Code.exe"],
  ])
    await openWindowsApp(name, {
      env,
      exists: (path) => path === file,
      run: launch(file),
    });
});

test("Store apps require registration and launch only by their fixed identifier", async () => {
  const explorer = "C:\\Windows\\explorer.exe";
  for (const [name, id] of [
    ["whatsapp", "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"],
    ["teams", "MSTeams_8wekyb3d8bbwe!MSTeams"],
  ]) {
    const exists = (path) => path === explorer;
    await openWindowsApp(name, {
      env,
      exists,
      installed: (family) => family === id.split("!")[0],
      run: launch(explorer, ["shell:AppsFolder\\" + id]),
    });
    await assert.rejects(
      openWindowsApp(name, {
        env,
        exists,
        installed: () => false,
        run: assert.fail,
      }),
      /was not found/,
    );
  }
});

test("missing files and invalid install folders never fall back to PATH", async () => {
  for (const root of [
    "",
    "relative",
    "C:relative",
    "\\\\server\\share",
    "D:\\Apps\\..",
  ]) {
    await assert.rejects(
      openWindowsApp("edge", {
        env: { ProgramFiles: root, PATH: env.PATH },
        exists: assert.fail,
        run: assert.fail,
      }),
      /was not found/,
    );
  }
  await assert.rejects(
    openWindowsApp("word", { env, exists: () => false, run: assert.fail }),
    /was not found/,
  );
});

test("launch errors omit local paths and never try another program", async () => {
  let attempts = 0;
  await assert.rejects(
    openWindowsApp("vscode", {
      env,
      exists: () => true,
      run(file) {
        attempts++;
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("error", Error("spawn " + file)));
        return child;
      },
    }),
    { message: "Could not open VS Code." },
  );
  assert.equal(attempts, 1);
});

test("package lookup errors omit system details", async () => {
  await assert.rejects(
    openWindowsApp("teams", {
      env,
      installed() {
        throw Error("private installation path");
      },
      run: assert.fail,
    }),
    { message: "Could not check whether Teams is installed." },
  );
});

const startList = [
  {
    Name: "Adobe Illustrator 2026",
    AppID:
      "{6D809377-6AF0-444B-8957-A3773F02200E}\\Adobe\\Adobe Illustrator 2026\\Support Files\\Contents\\Windows\\Illustrator.exe",
  },
  {
    Name: "Adobe Photoshop 2026",
    AppID:
      "{6D809377-6AF0-444B-8957-A3773F02200E}\\Adobe\\Adobe Photoshop 2026\\Support Files\\Contents\\Windows\\Photoshop.exe",
  },
  { Name: "Microsoft Word", AppID: "Microsoft.Office.WINWORD.EXE.15" },
  { Name: "Broken", AppID: 'bad"id' },
];
test("installed Windows apps resolve by display name without ambiguity", () => {
  assert.equal(matchStartApp("illustrator", startList), startList[0]);
  assert.equal(matchStartApp("Adobe Illustrator", startList), startList[0]);
  assert.equal(matchStartApp("Illustrator 2026", startList), startList[0]);
  assert.equal(matchStartApp("photoshop", startList), startList[1]);
  assert.equal(matchStartApp("adobe", startList), null);
  assert.equal(matchStartApp("unknown app", startList), null);
  assert.equal(matchStartApp("word", startList), startList[2]);
  assert.equal(matchStartApp("../illustrator", startList), null);
});
test("only plain short display names can be app queries", () => {
  for (const name of [
    "illustrator",
    "Adobe Illustrator",
    "Visual Studio Code",
    "A & B",
    "Notes+",
  ])
    assert.equal(safeAppQuery(name), true, name);
  for (const name of [
    "",
    "a",
    "word and type hello",
    "excel.exe",
    "C:\\Apps\\Code.exe",
    "https://example.org",
    "__proto__",
    "Constructor",
    "word /m",
    null,
    42,
  ])
    assert.equal(safeAppQuery(name), false, String(name));
});
test("an installed Windows app launches by its registered identifier", async () => {
  const explorer = "C:\\Windows\\explorer.exe";
  await openWindowsApp("illustrator", {
    env,
    exists: (path) => path === explorer,
    startApps: async () => startList,
    run: launch(explorer, ["shell:AppsFolder\\" + startList[0].AppID]),
  });
  await assert.rejects(
    openWindowsApp("illustrator", {
      env,
      startApps: async () => [],
      run: assert.fail,
    }),
    /Unsupported app/,
  );
  await assert.rejects(
    openWindowsApp("illustrator", {
      env,
      startApps: async () => {
        throw Error("private detail");
      },
      run: assert.fail,
    }),
    { message: "Could not check installed Windows apps." },
  );
});
test("classic apps launch by their registered executable path", async () => {
  const direct =
    "C:\\Program Files\\Adobe\\Adobe Illustrator 2026\\Support Files\\Contents\\Windows\\Illustrator.exe";
  await openWindowsApp("illustrator", {
    env,
    exists: (path) => path === direct,
    startApps: async () => startList,
    run: launch(direct),
  });
});
test("the Start Apps query is a fixed command parsed defensively", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => {};
  let seen;
  const pending = queryStartApps(
    (file, args, options) => {
      seen = { file, args, options };
      return child;
    },
    { SystemRoot: "C:\\Windows" },
  );
  assert.match(seen.file, /powershell\.exe$/i);
  assert.equal(seen.options.shell, false);
  assert.ok(!seen.args.join(" ").includes("illustrator"));
  child.stdout.write(JSON.stringify([startList[0]]));
  child.emit("close", 0);
  assert.deepEqual(await pending, [startList[0]]);
});
test("focus brings a running window forward through a fixed script", async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.lines = [];
  child.stdin.on("data", (chunk) => child.stdin.lines.push(chunk.toString()));
  let command;
  const pending = focusWindowsApp("Illustrator", {
    env: { SystemRoot: "C:\\Windows" },
    run: (file, args, options) => {
      command = { file, args, options };
      return child;
    },
  });
  assert.match(command.file, /powershell\.exe$/i);
  assert.equal(command.options.shell, false);
  assert.ok(!command.args.join(" ").includes("Illustrator"));
  assert.match(command.args.at(-1), /SetForegroundWindow/);
  assert.deepEqual(child.stdin.lines, ["Illustrator\n"]);
  child.emit("close", 0);
  await pending;
  for (const [code, message] of [
    [2, /is not running/],
    [1, /Could not bring Illustrator to the front/],
  ]) {
    const failing = new EventEmitter();
    failing.stdin = new PassThrough();
    failing.stdin.on("error", () => {});
    const result = focusWindowsApp("Illustrator", {
      run: () => failing,
    });
    failing.emit("close", code);
    await assert.rejects(result, message);
  }
  await assert.rejects(
    focusWindowsApp("C:\\Apps\\Code.exe", { run: assert.fail }),
    /Unsupported app/,
  );
});
test(
  "Windows accepts plain app names for resolution and local opens",
  { skip: process.platform !== "win32" },
  () => {
    assert.deepEqual(validate([{ action: "open", text: "Illustrator" }]), [
      { action: "open", text: "illustrator" },
    ]);
    assert.deepEqual(local("open illustrator", "en", "win32"), {
      action: "open",
      text: "illustrator",
    });
    assert.deepEqual(validate([{ action: "focus", text: "Illustrator" }]), [
      { action: "focus", text: "illustrator" },
    ]);
    assert.throws(
      () => validate([{ action: "focus", text: "C:\\Apps\\Code.exe" }]),
      /Unsupported app/,
    );
  },
);

test(
  "Windows can query a package without starting Explorer",
  {
    skip: process.platform !== "win32",
  },
  async () => {
    // No launch root, whether or not the package is registered.
    await assert.rejects(
      openWindowsApp("whatsapp", {
        env: {},
        exists: assert.fail,
        run: assert.fail,
      }),
      /was not found/,
    );
  },
);
