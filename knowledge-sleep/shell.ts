/**
 * Splits a shell command into simple commands, enough to recognise an `ask` call and the files
 * a command opened. It never executes or expands anything. A word that depends on expansion is
 * marked `dynamic`. Heredoc bodies are dropped: their text is data, not commands.
 */
export type Simple = { argv: string[]; dynamic: boolean; pipedTo?: string };

const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "time", "exec", "command", "nohup", "env", "sudo"]);
const SHELL = /^(?:.*\/)?(?:ba|z|da)?sh$/;

export function parseShell(source: string): Simple[] {
  const out: Simple[] = [];
  const nested: string[] = [];
  let argv: string[] = [], word: string | null = null, dynamic = false;
  const heredocs: { tag: string; tabs: boolean }[] = [];
  const endWord = () => { if (word !== null) { argv.push(word); word = null; } };
  const endCommand = (op: string) => {
    endWord();
    const previous = out.at(-1);
    while (argv.length && (KEYWORDS.has(argv[0]!) || /^[A-Za-z_]\w*=/.test(argv[0]!))) argv.shift();
    if (argv[0] === "timeout") { argv.shift(); while (argv[0]?.startsWith("-")) argv.shift(); argv.shift(); }
    if (argv.length) {
      // The text after `sh -c` and `eval` is a command too.
      const body = argv[0] === "eval" ? argv.slice(1).join(" ") : SHELL.test(argv[0]!) ? argv[argv.findIndex((w) => /^-[a-z]*c$/.test(w)) + 1 || argv.length] : undefined;
      if (body) nested.push(body);
      if (previous?.pipedTo === "") previous.pipedTo = argv[0]!;
      out.push({ argv, dynamic, ...(op === "|" ? { pipedTo: "" } : {}) });
    }
    argv = []; dynamic = false;
  };
  /** Index just past the `)` that closes a `$(` whose body starts at `from`. */
  const closing = (from: number) => {
    let depth = 1, quote = "";
    for (let i = from; i < source.length; i++) {
      const c = source[i]!;
      if (c === "\\" && quote !== "'") { i++; continue; }
      if (quote) { if (c === quote) quote = ""; continue; }
      if (c === "'" || c === '"') quote = c;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return i + 1;
    }
    return source.length;
  };
  const substitution = (i: number): number => {
    dynamic = true;
    if (source.startsWith("$(", i)) {
      const end = closing(i + 2);
      nested.push(source.slice(i + 2, end - 1));
      word = (word ?? "") + "$()";
      return end - 1;
    }
    if (source[i] === "`") {
      const end = source.indexOf("`", i + 1);
      if (end < 0) return source.length;
      nested.push(source.slice(i + 1, end));
      word = (word ?? "") + "$()";
      return end;
    }
    word = (word ?? "") + "$";
    return i;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === "\\") {
      if (source[i + 1] === "\n") { i++; continue; }
      word = (word ?? "") + (source[++i] ?? ""); continue;
    }
    if (c === "'") {
      const end = source.indexOf("'", i + 1);
      word = (word ?? "") + source.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? source.length : end; continue;
    }
    if (c === '"') {
      word ??= "";
      for (i++; i < source.length && source[i] !== '"'; i++) {
        if (source[i] === "\\" && source[i + 1] === "\n") { i++; continue; }
        if (source[i] === "\\" && /["\\$`\n]/.test(source[i + 1] ?? "")) { word += source[++i]; continue; }
        if (source[i] === "$" || source[i] === "`") { i = substitution(i); continue; }
        word += source[i];
      }
      continue;
    }
    if (c === "$" || c === "`") { i = substitution(i); continue; }
    if (c === "#" && word === null) { while (i + 1 < source.length && source[i + 1] !== "\n") i++; continue; }
    if (c === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
      endWord();
      const m = /^<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(source.slice(i, i + 80));
      if (m) { heredocs.push({ tag: m[3]!, tabs: m[1] === "-" }); i += m[0].length - 1; continue; }
    }
    if (c === "\n") {
      endCommand("\n");
      for (const { tag, tabs } of heredocs.splice(0)) {
        while (i < source.length) {
          const end = source.indexOf("\n", i + 1);
          const line = source.slice(i + 1, end < 0 ? undefined : end);
          i = end < 0 ? source.length : end;
          if ((tabs ? line.replace(/^\t+/, "") : line) === tag) break;
        }
      }
      continue;
    }
    if (c === "<" || c === ">") { // A redirection target is not an argument.
      if (word !== null && /^\d$/.test(word)) word = null; else endWord();
      const m = /^[<>]{1,3}&?\s*(?:"[^"]*"|'[^']*'|[^\s;|&()<>]*)/.exec(source.slice(i));
      i += m![0].length - 1; continue;
    }
    if (c === "&" && source[i + 1] === ">") continue;
    if (c === "(" && word === null) { endCommand("("); continue; }
    if (c === ";" || c === "&" || c === "|" || c === ")") {
      const pipe = c === "|" && source[i + 1] !== "|";
      endCommand(pipe ? "|" : c);
      while (/[;&|]/.test(source[i + 1] ?? "")) i++;
      continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }
    word = (word ?? "") + c;
  }
  endCommand("");
  for (const body of nested) out.push(...parseShell(body));
  return out;
}

/**
 * String literals of the JavaScript that Codex sends to its `exec` tool. The commands are inside them.
 * An interpolation in a template literal becomes `$`, which the shell parser treats as dynamic.
 */
export function jsStrings(source: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const quote = source[i]!;
    if (quote === "/" && source[i + 1] === "/") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    let value = "";
    for (i++; i < source.length && source[i] !== quote; i++) {
      const c = source[i]!;
      if (c === "\\") {
        const n = source[++i]!;
        if (n === "u" || n === "x") {
          const m = /^(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(source.slice(i, i + 10));
          if (m) { value += String.fromCodePoint(parseInt((m[1] ?? m[2] ?? m[3])!, 16)); i += m[0].length - 1; }
        } else value += ({ n: "\n", t: "\t", r: "\r", "\n": "" } as Record<string, string>)[n] ?? n;
      } else if (quote === "`" && c === "$" && source[i + 1] === "{") {
        let depth = 1;
        for (i += 2; i < source.length && depth; i++) depth += source[i] === "{" ? 1 : source[i] === "}" ? -1 : 0;
        i--; value += "$";
      } else value += c;
    }
    out.push(value);
  }
  return out;
}

export function join(dir: string, path: string): string {
  const home = process.env.HOME ?? "";
  const full = path.startsWith("/") ? path : path.startsWith("~/") || path === "~" ? home + path.slice(1) : `${dir}/${path}`;
  const parts: string[] = [];
  for (const p of full.split("/")) { if (p === "..") parts.pop(); else if (p && p !== ".") parts.push(p); }
  return "/" + parts.join("/");
}

/** Every `workdir` in the call of a Codex tool, also one that a variable with a literal value holds. */
export function workdirs(source: string, cwd: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/\bworkdir\b["']?\s*(?:[:=]\s*(?:(["'`])([^"'`$]+)\1|([A-Za-z_]\w*)))?/g)) {
    if (m[2]) { out.push(join(cwd, m[2])); continue; }
    for (const v of source.matchAll(new RegExp(`\\b${m[3] ?? "workdir"}\\s*=\\s*(["'\`])([^"'\`$]+)\\1`, "g"))) out.push(join(cwd, v[2]!));
  }
  return [...new Set(out)];
}

/** The path that `git -C` names. After the subcommand, `-C` means something else. */
function gitDirectory(argv: string[]): string | undefined {
  for (let i = 1; argv[i]?.startsWith("-"); i++) {
    if (argv[i] === "-C") return argv[i + 1];
    if (argv[i] === "-c") i++;
  }
}

/** Directories that `cd` and `git -C` name. One that depends on a variable is unknown and left out. */
export function directories(commands: Simple[], cwd: string): string[] {
  const out: string[] = [];
  let dir = cwd;
  for (const { argv } of commands) {
    const target = argv[0] === "cd" || argv[0] === "pushd" ? argv.slice(1).find((w) => !w.startsWith("-")) ?? "~" : argv[0] === "git" ? gitDirectory(argv) : undefined;
    if (target === undefined || target.includes("$") || argv[0] !== "git" && argv[1] === "-" || !dir && !/^[/~]/.test(target)) continue;
    const path = join(dir, target);
    out.push(path);
    if (argv[0] !== "git") dir = path;
  }
  return out;
}
