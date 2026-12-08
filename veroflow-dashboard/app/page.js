'use client';

import { useState, useEffect, useCallback } from 'react';

const API_URL = 'http://127.0.0.1:8000';

const folderName = (p) => (p ? p.split('/').filter(Boolean).pop() : '');
const runUrl = (folder, file) => `${API_URL}/runs/${folder}/${file}`;

const screenshotUrl = (fullPath) => {
  if (!fullPath) return null;
  const idx = fullPath.indexOf('runs/');
  if (idx !== -1) return `${API_URL}/${fullPath.slice(idx)}`;
  return `${API_URL}/screenshots/${fullPath.split('/').pop()}`;
};

const suiteUrl = (id, file) => `${API_URL}/suites/${id}/${file}`;
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 1000) / 10}%`);
const secs = (x) => (x === null || x === undefined ? 'n/a' : `${x} s`);

// FastAPI errors arrive as {"detail": "..."}; show the message, not the JSON.
async function errorText(res) {
  const raw = await res.text();
  try {
    const d = JSON.parse(raw).detail;
    if (d) return typeof d === 'string' ? d : JSON.stringify(d);
  } catch (e) {}
  return `HTTP ${res.status}: ${raw.slice(0, 300)}`;
}

const ARTIFACTS = [
  ['instruction.txt', 'Original test instruction'],
  ['parsed_actions.json', 'Instruction parsing output'],
  ['screen_label.txt', 'First-screen recognition label'],
  ['rag_match.json', 'Screen memory (RAG) match'],
  ['generated_code.py', 'Generated test case'],
  ['steps.json', 'Per-step results'],
  ['screens.json', 'Screen map (agent mode)'],
  ['goal_result.json', 'Judge checks (goal mode)'],
  ['metrics.json', 'Run metrics'],
  ['result.json', 'Complete run result'],
];

// A first line such as "HAB-12" is the test case ID.
const testCaseId = (instruction) => {
  const first = (instruction || '').split('\n')[0].trim();
  return /^[A-Za-z]{2,}[-_ ]?\d+[A-Za-z0-9_-]*$/.test(first) ? first.toUpperCase() : '';
};

/* ---------- small building blocks ---------- */

function Panel({ title, subtitle, right, children }) {
  return (
    <section className="bg-white border border-slate-200 rounded-xl">
      <div className="px-6 pt-5 pb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          {subtitle && <p className="text-sm text-slate-600 mt-0.5">{subtitle}</p>}
        </div>
        {right}
      </div>
      <div className="px-6 pb-6">{children}</div>
    </section>
  );
}

function Pill({ tone = 'gray', children, title }) {
  const tones = {
    green: 'bg-emerald-50 text-emerald-800',
    red: 'bg-red-50 text-red-800',
    blue: 'bg-blue-50 text-blue-800',
    amber: 'bg-amber-50 text-amber-900',
    gray: 'bg-slate-100 text-slate-700',
  };
  return (
    <span
      title={title}
      className={`inline-flex items-center px-2.5 py-0.5 text-xs font-semibold rounded-full whitespace-nowrap ${tones[tone] || tones.gray}`}
    >
      {children}
    </span>
  );
}

function Stat({ label, value, sub, tone, icon }) {
  const color = tone === 'green' ? 'text-emerald-700' : tone === 'red' ? 'text-red-700' : 'text-slate-900';
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">{label}</p>
      <p className={`mt-2 flex items-center gap-2.5 text-3xl font-semibold tracking-tight ${color}`}>
        {icon}
        {value}
      </p>
      {sub && <p className="text-sm text-slate-600 mt-2 break-words">{sub}</p>}
    </div>
  );
}

function Th({ children }) {
  return (
    <th scope="col" className="py-2.5 pr-4 text-left text-xs font-semibold uppercase tracking-wider text-slate-600">
      {children}
    </th>
  );
}

function VerdictIcon({ passed }) {
  return passed ? (
    <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26">
      <circle cx="13" cy="13" r="13" fill="#047857" />
      <path d="M7.5 13.5l3.6 3.6 7.4-8" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ) : (
    <svg aria-hidden="true" width="26" height="26" viewBox="0 0 26 26">
      <circle cx="13" cy="13" r="13" fill="#B91C1C" />
      <path d="M8.5 8.5l9 9m0-9l-9 9" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function Shot({ src, alt, onPreview, className }) {
  const [broken, setBroken] = useState(false);
  if (!src || broken) return <span className="text-sm text-slate-500">-</span>;
  return (
    <button type="button" onClick={() => onPreview(src)} className="block rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600">
      <img src={src} alt={alt} onError={() => setBroken(true)} className={`border border-slate-200 rounded hover:opacity-80 ${className}`} />
    </button>
  );
}

function resolvedBy(decided) {
  if (!decided) return { label: 'Label match', tone: 'gray', full: 'Resolved by exact label matching' };
  if (decided.startsWith('validator')) return { label: 'Validator', tone: 'amber', full: decided };
  if (decided.startsWith('fallback')) return { label: 'Fallback', tone: 'amber', full: decided };
  if (decided.startsWith('label match') || decided.startsWith('exact label')) return { label: 'Label match', tone: 'gray', full: decided };
  if (decided.startsWith('auto-scroll')) return { label: 'Auto-scroll', tone: 'gray', full: decided };
  if (decided.startsWith('vision')) return { label: 'Vision', tone: 'blue', full: decided };
  return { label: 'LLM', tone: 'blue', full: 'Element chosen by the language model' };
}

/* ---------- one run ---------- */

function RunView({ result, steps, screens, goal, folder, elapsed, onPreview }) {
  const parsed = Array.isArray(result?.parsed_actions) ? result.parsed_actions : [];
  const isPassed = result?.status === 'passed';
  const passedSteps = steps ? steps.filter((s) => s.status === 'passed').length : null;
  const totalSteps = Math.max(parsed.length, steps ? steps.length : 0);
  const rate = passedSteps !== null && totalSteps > 0 ? Math.round((passedSteps / totalSteps) * 100) : null;

  const simMatch = result?.screen_source ? result.screen_source.match(/similarity:\s*([\d.]+)/) : null;
  const firstReused = result?.screen_source ? result.screen_source.startsWith('Reused') : false;
  const hits = screens ? screens.filter((s) => (s.source || '').startsWith('memory hit')).length : null;

  const memoryValue = screens && screens.length > 0 ? `${hits} of ${screens.length}` : result?.screen_source ? (firstReused ? 'Hit' : 'Miss') : 'n/a';
  const memorySub =
    screens && screens.length > 0
      ? 'screens recognized from memory'
      : simMatch
      ? `First screen, similarity ${simMatch[1]}`
      : result?.screen_source || '';

  const checks = Array.isArray(goal?.checks) ? goal.checks : [];
  const metChecks = checks.filter((c) => c.met).length;

  const stages = [
    { name: 'Instruction parsing', detail: `${parsed.length} action${parsed.length === 1 ? '' : 's'} extracted`, ok: parsed.length > 0 },
    {
      name: 'Screen recognition',
      detail: screens && screens.length > 0 ? `${screens.length} screens recognized, ${hits} from memory` : result?.screen_source || 'Not available',
      ok: !!result?.screen_label || (screens && screens.length > 0),
    },
    { name: 'Test execution', detail: passedSteps !== null ? `${passedSteps} of ${totalSteps} steps passed` : 'Step data unavailable', ok: isPassed },
    { name: 'Verdict', detail: (result?.status || 'unknown').toUpperCase(), ok: isPassed },
  ];

  // Step detail: start on the first failed step, otherwise the last step.
  const [selectedN, setSelectedN] = useState(null);
  const firstFailed = steps ? steps.find((s) => s.status !== 'passed') : null;
  const fallbackN = firstFailed ? firstFailed.n : steps && steps.length > 0 ? steps[steps.length - 1].n : null;
  const activeN = selectedN !== null ? selectedN : fallbackN;
  const active = steps ? steps.find((s) => s.n === activeN) : null;

  const [copied, setCopied] = useState(false);
  const copyCode = () => {
    if (result?.generated_code && navigator?.clipboard) {
      navigator.clipboard.writeText(result.generated_code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const id = testCaseId(result?.instruction);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          {folder && <p className="text-sm text-slate-600">Run history / {folder}</p>}
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 mt-1">{id ? `Test case ${id}` : 'Test run result'}</h1>
          {(result?.app || result?.llm_model) && (
            <p className="text-sm text-slate-600 mt-1">
              {[result.app, result.device, result.llm_model].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          <button
            type="button"
            onClick={() => window.print()}
            className="h-11 px-4 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-900 hover:bg-slate-50"
          >
            Save as PDF
          </button>
        {result?.generated_code && (
          <button
            type="button"
            onClick={copyCode}
            className="h-11 px-4 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-900 hover:bg-slate-50"
          >
            {copied ? 'Copied' : 'Copy Appium code'}
          </button>
        )}
        </div>
      </header>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <Stat
          label="Verdict"
          value={(result?.status || 'unknown').toUpperCase()}
          tone={isPassed ? 'green' : 'red'}
          icon={<VerdictIcon passed={isPassed} />}
          sub={checks.length > 0 ? `${metChecks} of ${checks.length} expected results met` : undefined}
        />
        <Stat
          label="Step success rate"
          value={rate !== null ? `${rate}%` : 'n/a'}
          sub={passedSteps !== null ? `${passedSteps} of ${totalSteps} steps passed` : 'No step data'}
        />
        <Stat label="Screen memory (RAG)" value={memoryValue} sub={memorySub} />
        <Stat
          label="Duration"
          value={
            elapsed !== null && elapsed !== undefined
              ? `${elapsed.toFixed(1)} s`
              : result?.timing?.total_seconds !== undefined
              ? `${result.timing.total_seconds} s`
              : 'n/a'
          }
          sub={folder}
        />
      </div>

      {result?.crash?.detected && (
        <section className="bg-red-50 border border-red-300 rounded-xl p-6" aria-label="App crash">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-red-900">App crash detected</h2>
              <p className="text-sm text-red-900 mt-1">
                {result.crash.kind} in <span className="font-mono">{result.crash.process}</span>
              </p>
            </div>
            {folder && (
              <a href={runUrl(folder, 'crash.log')} target="_blank" rel="noreferrer" className="inline-flex items-center h-11 px-3 text-sm font-semibold text-red-900 underline">
                Open crash log
              </a>
            )}
          </div>
          <p className="mt-3 font-mono text-sm text-red-950 break-words">{result.crash.summary}</p>
        </section>
      )}

      {result?.error && (
        <Panel title="Failure details" subtitle="Why this run was marked as failed">
          <pre className="bg-red-50 border border-red-200 text-red-900 text-sm p-4 rounded-lg whitespace-pre-wrap break-words font-mono">
            {result.error}
          </pre>
        </Panel>
      )}

      {result?.metrics && (result.metrics.mean_plan_seconds !== undefined || result.metrics.launch_seconds !== undefined) && (
        <Panel title="Performance" subtitle="Measured during this run">
          <dl className="grid grid-cols-2 md:grid-cols-5 gap-4">
            {[
              ['App launch', secs(result.metrics.launch_seconds), 'Install, start and first screen'],
              ['Planner (LLM) per step', secs(result.metrics.mean_plan_seconds), 'Average time to decide an action'],
              ['Action per step', secs(result.metrics.mean_action_seconds), 'Find, tap or type, screenshots'],
              ['Screen settle', secs(result.metrics.mean_settle_seconds), 'Average time until the screen is still (max 3 s)'],
              [
                'Slowest step',
                result.metrics.slowest_step ? secs(result.metrics.slowest_step.seconds) : 'n/a',
                result.metrics.slowest_step ? `#${result.metrics.slowest_step.n} ${result.metrics.slowest_step.action} ${result.metrics.slowest_step.target}` : '',
              ],
            ].map(([label, value, note]) => (
              <div key={label} className="min-w-0">
                <dt className="text-xs font-semibold uppercase tracking-wider text-slate-600">{label}</dt>
                <dd className="text-xl font-semibold text-slate-900 mt-1">{value}</dd>
                <dd className="text-sm text-slate-600 mt-0.5 break-words">{note}</dd>
              </div>
            ))}
          </dl>
        </Panel>
      )}

      {checks.length > 0 && (
        <Panel title="Expected against actual" subtitle="The judge compares each expected result with the text on the final screen">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-slate-200">
                  <Th>Expected result</Th>
                  <Th>Checked by</Th>
                  <Th>Final screen</Th>
                  <Th>Result</Th>
                </tr>
              </thead>
              <tbody>
                {checks.map((c, i) => (
                  <tr key={i} className="border-b border-slate-100 align-top">
                    <td className="py-3 pr-4 font-semibold text-slate-900">{c.expected}</td>
                    <td className="py-3 pr-4 text-slate-700 whitespace-nowrap">
                      {c.method === 'LLM judge' ? 'Language model' : c.method === 'exact text' ? 'Exact text' : 'Exact text, must be absent'}
                    </td>
                    <td className="py-3 pr-4 text-slate-700 break-words">{c.evidence || '-'}</td>
                    <td className="py-3">
                      <Pill tone={c.met ? 'green' : 'red'}>{c.met ? 'Met' : 'Not met'}</Pill>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {result?.instruction && (
          <Panel title="Test case" subtitle="As written by the tester">
            <p className="text-sm text-slate-800 whitespace-pre-wrap break-words leading-relaxed">{result.instruction}</p>
          </Panel>
        )}
        <Panel title="Pipeline stages" subtitle="Output of each stage for this run">
          <ol className="space-y-3">
            {stages.map((s, i) => (
              <li key={s.name} className="flex items-start gap-3">
                <span
                  className={`mt-0.5 inline-flex shrink-0 items-center justify-center w-6 h-6 rounded-full text-xs font-semibold text-white ${
                    s.ok ? 'bg-emerald-700' : 'bg-red-700'
                  }`}
                >
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">
                    {s.name} <span className="sr-only">{s.ok ? '(ok)' : '(problem)'}</span>
                  </p>
                  <p className="text-sm text-slate-600 break-words">{s.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </Panel>
      </div>

      <Panel title="Execution steps" subtitle="Select a step to see its screenshots before and after the action">
        {!steps ? (
          <p className="text-sm text-slate-600">Per-step data is not available for this run.</p>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
            <div className="xl:col-span-3 overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200">
                    <Th>#</Th>
                    <Th>Action</Th>
                    <Th>Target</Th>
                    <Th>Resolved by</Th>
                    <Th>Time</Th>
                    <Th>Status</Th>
                    <Th>&nbsp;</Th>
                  </tr>
                </thead>
                <tbody>
                  {steps.map((s) => {
                    const rb = resolvedBy(s.decided_by);
                    const on = s.n === activeN;
                    return (
                      <tr key={s.n} className={`border-b border-slate-100 align-middle ${on ? 'bg-blue-50' : ''}`}>
                        <td className="py-2 pr-4 pl-2 text-slate-600">{s.n}</td>
                        <td className="py-2 pr-4 font-mono text-xs text-slate-900">{s.action}</td>
                        <td className="py-2 pr-4 font-medium text-slate-900">{s.target}</td>
                        <td className="py-2 pr-4">
                          <Pill tone={rb.tone} title={rb.full}>{rb.label}</Pill>
                        </td>
                        <td className="py-2 pr-4 text-slate-700 whitespace-nowrap" title={s.plan_seconds !== undefined ? `planner ${s.plan_seconds} s + action ${s.action_seconds} s` : undefined}>
                          {s.action_seconds !== undefined ? `${Math.round(((s.plan_seconds || 0) + s.action_seconds) * 10) / 10} s` : '-'}
                        </td>
                        <td className="py-2 pr-4">
                          <Pill tone={s.status === 'passed' ? 'green' : 'red'}>{s.status === 'passed' ? 'Passed' : 'Failed'}</Pill>
                        </td>
                        <td className="py-2 pr-2 text-right">
                          <button
                            type="button"
                            onClick={() => setSelectedN(s.n)}
                            aria-pressed={on}
                            className="h-11 px-3 rounded-lg text-sm font-medium text-blue-800 hover:bg-blue-100"
                          >
                            {on ? 'Showing' : 'View'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="xl:col-span-2">
              {active ? (
                <div className="border border-slate-200 rounded-xl p-5 space-y-4">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-slate-600">Step {active.n}</p>
                    <p className="text-base font-semibold text-slate-900 mt-1 break-words">
                      {active.action} {active.target}
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <figure>
                      <Shot
                        src={runUrl(folder, `step_${active.n}_before.png`)}
                        alt={`Screen before step ${active.n}`}
                        onPreview={onPreview}
                        className="w-full"
                      />
                      <figcaption className="text-sm text-slate-600 mt-2">Before</figcaption>
                    </figure>
                    <figure>
                      <Shot src={runUrl(folder, active.screenshot)} alt={`Screen after step ${active.n}`} onPreview={onPreview} className="w-full" />
                      <figcaption className="text-sm text-slate-600 mt-2">After</figcaption>
                    </figure>
                  </div>
                  <dl className="text-sm space-y-2">
                    {active.screen && (
                      <div className="flex gap-2">
                        <dt className="w-28 shrink-0 text-slate-600">Screen</dt>
                        <dd className="text-slate-900 break-words">
                          {active.screen}
                          {active.screen_source ? ` (${(active.screen_source || '').startsWith('memory hit') ? 'memory hit' : 'new screen'})` : ''}
                        </dd>
                      </div>
                    )}
                    {active.matched && (
                      <div className="flex gap-2">
                        <dt className="w-28 shrink-0 text-slate-600">Matched</dt>
                        <dd className="text-slate-900 break-words">{active.matched}</dd>
                      </div>
                    )}
                    {active.executed_via && (
                      <div className="flex gap-2">
                        <dt className="w-28 shrink-0 text-slate-600">Executed via</dt>
                        <dd className="text-slate-900 break-words">{active.executed_via}</dd>
                      </div>
                    )}
                    {active.error && (
                      <div className="flex gap-2">
                        <dt className="w-28 shrink-0 text-slate-600">Error</dt>
                        <dd className="text-red-800 break-words">{active.error}</dd>
                      </div>
                    )}
                  </dl>
                </div>
              ) : (
                <p className="text-sm text-slate-600">No step selected.</p>
              )}
            </div>
          </div>
        )}
      </Panel>

      {screens && screens.length > 0 && (
        <Panel title="Screen map" subtitle="Every screen visited: CLIP embedding, ChromaDB lookup, vision-model label on a miss">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead>
                <tr className="border-b border-slate-200">
                  <Th>Step</Th>
                  <Th>Screen</Th>
                  <Th>Source</Th>
                  <Th>Similarity</Th>
                  <Th>Screenshot</Th>
                </tr>
              </thead>
              <tbody>
                {screens.map((s) => (
                  <tr key={s.step} className="border-b border-slate-100 align-middle">
                    <td className="py-3 pr-4 text-slate-600">{s.step}</td>
                    <td className="py-3 pr-4 font-medium text-slate-900">{s.screen_name || 'Unlabeled'}</td>
                    <td className="py-3 pr-4">
                      <Pill tone={(s.source || '').startsWith('memory hit') ? 'blue' : 'gray'} title={s.source}>
                        {(s.source || '').startsWith('memory hit') ? 'Memory hit' : 'New screen'}
                      </Pill>
                    </td>
                    <td className="py-3 pr-4 text-slate-700">{s.similarity !== null && s.similarity !== undefined ? s.similarity : '-'}</td>
                    <td className="py-3">
                      <Shot src={runUrl(folder, s.screenshot)} alt={`Screen at step ${s.step}`} onPreview={onPreview} className="w-12" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {!(screens && screens.length > 0) && result?.screen_label && (
        <Panel
          title="Screen recognition"
          subtitle="First screen only (step mode)"
          right={<Pill tone={firstReused ? 'blue' : 'gray'}>{firstReused ? 'Memory hit' : 'New screen'}</Pill>}
        >
          <pre className="bg-slate-50 border border-slate-200 text-sm text-slate-800 p-4 rounded-lg whitespace-pre-wrap break-words font-mono">
            {result.screen_label}
          </pre>
          <p className="text-sm text-slate-600 mt-3">{result.screen_source}</p>
        </Panel>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Panel title="Parsed actions" subtitle="Structured actions extracted from the instruction">
          {parsed.length === 0 ? (
            <p className="text-sm text-slate-600">No actions were extracted.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-200">
                    <Th>#</Th>
                    <Th>Action</Th>
                    <Th>Target</Th>
                    <Th>Value</Th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.map((a, i) => (
                    <tr key={i} className="border-b border-slate-100 align-top">
                      <td className="py-2 pr-4 text-slate-600">{i + 1}</td>
                      <td className="py-2 pr-4 font-mono text-xs text-slate-900">{a.action}</td>
                      <td className="py-2 pr-4 text-slate-800 break-words">{a.target}</td>
                      <td className="py-2 text-slate-800 break-words">{a.value || ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Generated test case" subtitle="Executed steps as an Appium test">
          {result?.generated_code ? (
            <pre className="bg-slate-900 text-slate-100 text-xs p-4 rounded-lg overflow-auto font-mono max-h-96">{result.generated_code}</pre>
          ) : (
            <p className="text-sm text-slate-600">No test case was recorded.</p>
          )}
        </Panel>
      </div>

      {(result?.before_screenshot || result?.after_screenshot) && (
        <Panel title="Session start and end" subtitle="Application state when the session started and when the run ended">
          <div className="flex flex-wrap gap-8">
            {result?.before_screenshot && (
              <figure>
                <Shot src={screenshotUrl(result.before_screenshot)} alt="Screen at session start" onPreview={onPreview} className="w-44" />
                <figcaption className="text-sm text-slate-600 mt-2">Start</figcaption>
              </figure>
            )}
            {result?.after_screenshot && (
              <figure>
                <Shot src={screenshotUrl(result.after_screenshot)} alt="Screen at the end of the run" onPreview={onPreview} className="w-44" />
                <figcaption className="text-sm text-slate-600 mt-2">End</figcaption>
              </figure>
            )}
          </div>
        </Panel>
      )}

      {folder && (
        <Panel title="Run artifacts" subtitle={`Stored at backend/storage/runs/${folder}`}>
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {[...ARTIFACTS, ...(result?.crash?.detected ? [['crash.log', 'Crash and ANR log']] : [])].map(([file, desc]) => (
              <li key={file} className="flex items-center justify-between gap-4 border border-slate-200 rounded-lg px-4 py-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 font-mono">{file}</p>
                  <p className="text-sm text-slate-600">{desc}</p>
                </div>
                <a
                  href={runUrl(folder, file)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center h-11 px-2 text-sm font-medium text-blue-800 hover:underline"
                >
                  Open
                </a>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

/* ---------- run history ---------- */

function HistoryTab({ runs, loading, error, onOpen, onRefresh }) {
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Run history</h1>
          <p className="text-sm text-slate-600 mt-1">Most recent runs stored on the backend</p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="h-11 px-4 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-900 hover:bg-slate-50"
        >
          Refresh
        </button>
      </header>
      <section className="bg-white border border-slate-200 rounded-xl p-6">
        {loading && <p className="text-sm text-slate-600">Loading runs</p>}
        {error && <p className="text-sm text-red-800">{error}</p>}
        {!loading && !error && runs.length === 0 && <p className="text-sm text-slate-600">No runs found yet.</p>}
        {runs.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-slate-200">
                  <Th>Run</Th>
                  <Th>Verdict</Th>
                  <Th>Steps</Th>
                  <Th>Instruction</Th>
                  <Th>&nbsp;</Th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.run} className="border-b border-slate-100 align-middle">
                    <td className="py-2 pr-4 font-mono text-xs text-slate-700 whitespace-nowrap">{r.run}</td>
                    <td className="py-2 pr-4">
                      <span className="inline-flex gap-1.5">
                        <Pill tone={r.status === 'passed' ? 'green' : 'red'}>{(r.status || 'unknown').toUpperCase()}</Pill>
                        {r.crash && <Pill tone="red">CRASH</Pill>}
                      </span>
                    </td>
                    <td className="py-2 pr-4 text-slate-700 whitespace-nowrap">
                      {r.passed_steps !== null && r.passed_steps !== undefined ? `${r.passed_steps} / ${r.total_steps}` : `${r.total_steps}`}
                    </td>
                    <td className="py-2 pr-4 text-slate-700 max-w-md truncate" title={r.instruction}>{r.instruction}</td>
                    <td className="py-2 text-right">
                      <button
                        type="button"
                        onClick={() => onOpen(r.run)}
                        className="h-11 px-3 rounded-lg text-sm font-medium text-blue-800 hover:bg-blue-50"
                      >
                        Open
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}


/* ---------- test suites ---------- */

function SuitesTab({ apkPath, apkName, uploadState, onUpload, onOpenRun }) {
  const [suites, setSuites] = useState([]);
  const [suiteFile, setSuiteFile] = useState('');
  const [repeat, setRepeat] = useState('1');
  const [startError, setStartError] = useState('');
  const [activeId, setActiveId] = useState('');
  const [progress, setProgress] = useState(null);
  const [past, setPast] = useState([]);

  const loadPast = useCallback(() => {
    fetch(`${API_URL}/suites-list`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : []))
      .then((list) => setPast(Array.isArray(list) ? list : []))
      .catch(() => setPast([]));
  }, []);

  useEffect(() => {
    fetch(`${API_URL}/test-suites`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : []))
      .then((list) => {
        setSuites(Array.isArray(list) ? list : []);
        if (Array.isArray(list) && list.length) setSuiteFile((cur) => cur || list[0].file);
      })
      .catch(() => setSuites([]));
    loadPast();
  }, [loadPast]);

  // Follow the selected suite: poll its progress every 4 s while it runs.
  useEffect(() => {
    if (!activeId) return;
    let stop = false;
    let timer = null;
    const tick = async () => {
      try {
        const r = await fetch(suiteUrl(activeId, 'progress.json'), { cache: 'no-store' });
        if (r.ok) {
          const d = await r.json();
          if (stop) return;
          setProgress(d);
          if (d.state !== 'running') {
            loadPast();
            return;
          }
        }
      } catch (e) {}
      if (!stop) timer = setTimeout(tick, 4000);
    };
    tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeId, loadPast]);

  const start = async () => {
    setStartError('');
    if (!suiteFile) return setStartError('Choose a suite.');
    if (!apkPath) return setStartError('Upload the APK first.');
    const fd = new FormData();
    fd.append('suite', suiteFile);
    fd.append('apk_path', apkPath);
    fd.append('repeat', repeat);
    try {
      const res = await fetch(`${API_URL}/run-suite`, { method: 'POST', body: fd });
      if (!res.ok) throw new Error(await errorText(res));
      const d = await res.json();
      setProgress(null);
      setActiveId(d.suite_id);
    } catch (e) {
      setStartError(e.message);
    }
  };

  const chosen = suites.find((x) => x.file === suiteFile);
  const sum = progress?.summary;
  const running = progress?.state === 'running';

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Test suites</h1>
          <p className="text-sm text-slate-600 mt-1">Run every saved test case of an app, and measure how often the verdict is right</p>
        </div>
        {sum && (
          <button
            type="button"
            onClick={() => window.print()}
            className="h-11 px-4 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-900 hover:bg-slate-50 print:hidden"
          >
            Save as PDF
          </button>
        )}
      </header>

      <div className="print:hidden">
        <Panel title="Run a suite" subtitle="Suites are JSON files in backend/test_suites/. Each test case has the verdict a human expects.">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div>
              <label htmlFor="suite" className="block text-sm font-medium text-slate-800 mb-2">Suite</label>
              <select
                id="suite"
                value={suiteFile}
                onChange={(e) => setSuiteFile(e.target.value)}
                className="block w-full h-11 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg px-2.5"
              >
                {suites.length === 0 && <option value="">No suites found</option>}
                {suites.map((x) => (
                  <option key={x.file} value={x.file}>
                    {x.name} ({x.cases} cases)
                  </option>
                ))}
              </select>
              {chosen?.test_data && <p className="text-sm text-slate-600 mt-2">Test data: {chosen.test_data}</p>}
            </div>
            <div>
              <label htmlFor="suite-apk" className="block text-sm font-medium text-slate-800 mb-2">APK</label>
              <input
                id="suite-apk"
                type="file"
                accept=".apk"
                onChange={onUpload}
                className="block w-full text-sm text-slate-900 bg-white border border-slate-300 rounded-lg p-2.5"
              />
              {uploadState === 'uploading' && <p className="text-sm text-slate-600 mt-2">Uploading {apkName}</p>}
              {uploadState === 'done' && <p className="text-sm text-emerald-800 mt-2">Ready: {apkName}</p>}
              {uploadState === 'error' && <p className="text-sm text-red-800 mt-2">Upload failed.</p>}
            </div>
            <div>
              <label htmlFor="repeat" className="block text-sm font-medium text-slate-800 mb-2">Runs per test case</label>
              <select
                id="repeat"
                value={repeat}
                onChange={(e) => setRepeat(e.target.value)}
                className="block w-full h-11 text-sm text-slate-900 bg-white border border-slate-300 rounded-lg px-2.5"
              >
                {['1', '2', '3'].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
              {chosen && (
                <p className="text-sm text-slate-600 mt-2">
                  {chosen.cases * Number(repeat)} runs, about {Math.round((chosen.cases * Number(repeat) * 4) / 6) / 10} hours
                </p>
              )}
            </div>
          </div>
          <div className="mt-6 flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={start}
              disabled={running}
              className="h-11 px-6 rounded-lg bg-blue-700 text-white text-sm font-semibold hover:bg-blue-800 disabled:opacity-60"
            >
              {running ? 'Suite running' : 'Run suite'}
            </button>
            {startError && <p role="alert" className="text-sm text-red-800">{startError}</p>}
            {running && <p className="text-sm text-slate-600">Do not use the emulator until the suite finishes. You can close this page; it keeps running.</p>}
          </div>
        </Panel>
      </div>

      {progress && (
        <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">{progress.suite}</h2>
              <p className="text-sm text-slate-600 mt-0.5">
                {progress.suite_id} · {progress.apk} · {progress.repeat} run{progress.repeat > 1 ? 's' : ''} per case · started {progress.started}
              </p>
            </div>
            <Pill tone={progress.state === 'finished' ? 'green' : progress.state === 'running' ? 'blue' : 'red'}>
              {progress.state === 'running' ? 'Running' : progress.state === 'finished' ? 'Finished' : 'Stopped'}
            </Pill>
          </div>

          {running && (
            <div>
              <div className="flex justify-between text-sm text-slate-700 mb-2">
                <span>{progress.current ? `Running ${progress.current.id} (run ${progress.current.repeat})` : 'Starting'}</span>
                <span>{progress.done} of {progress.total}</span>
              </div>
              <div className="h-2.5 rounded-full bg-slate-100 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
                <div className="h-full bg-blue-700 rounded-full" style={{ width: `${(progress.done / Math.max(progress.total, 1)) * 100}%` }} />
              </div>
            </div>
          )}

          {progress.error && <p className="text-sm text-red-800">{progress.error}</p>}

          {sum && (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
                <Stat label="Verdict accuracy" value={pct(sum.verdict_accuracy)} sub={`${sum.correct} of ${sum.runs - sum.errors} verdicts right`} tone={sum.false_passes === 0 && sum.false_fails === 0 ? 'green' : undefined} />
                <Stat label="False passes" value={String(sum.false_passes)} sub="PASSED when it should fail" tone={sum.false_passes > 0 ? 'red' : 'green'} />
                <Stat label="False fails" value={String(sum.false_fails)} sub="FAILED when it should pass" tone={sum.false_fails > 0 ? 'red' : undefined} />
                <Stat label="Consistent cases" value={`${sum.consistent_cases} of ${sum.cases}`} sub="Same verdict in every run" />
                <Stat label="Mean run time" value={secs(sum.mean_seconds)} sub={sum.errors ? `${sum.errors} run errors` : 'per test case'} />
              </div>

              <div className="overflow-x-auto">
                <h3 className="text-base font-semibold text-slate-900 mb-2">By test case</h3>
                <table className="w-full min-w-[620px] text-sm">
                  <thead>
                    <tr className="border-b border-slate-200">
                      <Th>Case</Th>
                      <Th>Type</Th>
                      <Th>Expected</Th>
                      <Th>Verdicts</Th>
                      <Th>Right</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(sum.per_case).map(([cid, c]) => (
                      <tr key={cid} className="border-b border-slate-100">
                        <td className="py-2.5 pr-4 font-semibold text-slate-900">{cid}</td>
                        <td className="py-2.5 pr-4 text-slate-700">{c.type}</td>
                        <td className="py-2.5 pr-4 text-slate-700">{c.expected}</td>
                        <td className="py-2.5 pr-4">
                          <span className="inline-flex flex-wrap gap-1.5">
                            {c.verdicts.map((v, i) => (
                              <Pill key={i} tone={v === c.expected ? 'green' : 'red'}>{v}</Pill>
                            ))}
                          </span>
                        </td>
                        <td className="py-2.5 text-slate-900">{c.correct} / {c.verdicts.length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {progress.rows?.length > 0 && (
            <div className="overflow-x-auto">
              <h3 className="text-base font-semibold text-slate-900 mb-2">All runs</h3>
              <table className="w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200">
                    <Th>Run</Th>
                    <Th>Case</Th>
                    <Th>Expected</Th>
                    <Th>Got</Th>
                    <Th>Time</Th>
                    <Th>&nbsp;</Th>
                  </tr>
                </thead>
                <tbody>
                  {progress.rows.map((r, i) => (
                    <tr key={i} className="border-b border-slate-100 align-middle">
                      <td className="py-1.5 pr-4 text-slate-600">{r.repeat}</td>
                      <td className="py-1.5 pr-4 font-medium text-slate-900">{r.id}</td>
                      <td className="py-1.5 pr-4 text-slate-700">{r.expected_verdict}</td>
                      <td className="py-1.5 pr-4">
                        <Pill tone={r.correct ? 'green' : 'red'} title={r.error || undefined}>{r.verdict}</Pill>
                      </td>
                      <td className="py-1.5 pr-4 text-slate-700 whitespace-nowrap">{r.seconds} s</td>
                      <td className="py-1.5 text-right print:hidden">
                        {r.run && (
                          <button type="button" onClick={() => onOpenRun(r.run)} className="h-11 px-3 rounded-lg text-sm font-medium text-blue-800 hover:bg-blue-50">
                            Open
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {sum && (
            <div className="flex flex-wrap gap-4 print:hidden">
              {['results.csv', 'summary.json', 'junit.xml'].map((f) => (
                <a key={f} href={suiteUrl(progress.suite_id, f)} target="_blank" rel="noreferrer" className="inline-flex items-center h-11 text-sm font-medium text-blue-800 underline font-mono">
                  {f}
                </a>
              ))}
            </div>
          )}
        </section>
      )}

      {past.length > 0 && (
        <div className="print:hidden">
          <Panel title="Previous suites">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200">
                    <Th>Suite run</Th>
                    <Th>Suite</Th>
                    <Th>Runs</Th>
                    <Th>Accuracy</Th>
                    <Th>&nbsp;</Th>
                  </tr>
                </thead>
                <tbody>
                  {past.map((p) => (
                    <tr key={p.suite_id} className="border-b border-slate-100 align-middle">
                      <td className="py-1.5 pr-4 font-mono text-xs text-slate-700 whitespace-nowrap">{p.suite_id}</td>
                      <td className="py-1.5 pr-4 text-slate-800">{p.suite}</td>
                      <td className="py-1.5 pr-4 text-slate-700">{p.done} / {p.total}</td>
                      <td className="py-1.5 pr-4 text-slate-900">{p.state === 'running' ? 'running' : pct(p.verdict_accuracy)}</td>
                      <td className="py-1.5 text-right">
                        <button type="button" onClick={() => setActiveId(p.suite_id)} className="h-11 px-3 rounded-lg text-sm font-medium text-blue-800 hover:bg-blue-50">
                          Open
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      )}
    </div>
  );
}

/* ---------- page ---------- */

export default function Dashboard() {
  const [tab, setTab] = useState('test');
  const [apkPath, setApkPath] = useState('');
  const [apkName, setApkName] = useState('');
  const [uploadState, setUploadState] = useState('idle');
  const [instruction, setInstruction] = useState('');
  const [formError, setFormError] = useState('');
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [steps, setSteps] = useState(null);
  const [screens, setScreens] = useState(null);
  const [goal, setGoal] = useState(null);
  const [elapsed, setElapsed] = useState(null);
  const [preview, setPreview] = useState(null);
  const [config, setConfig] = useState(null);

  useEffect(() => {
    fetch(`${API_URL}/settings`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then(setConfig)
      .catch(() => setConfig(null));
  }, [tab]);
  const [runs, setRuns] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');

  const folder = folderName(result?.run_folder);

  useEffect(() => {
    setSteps(null);
    setScreens(null);
    setGoal(null);
    if (!folder) return;
    const load = (file, setter, accept) =>
      fetch(runUrl(folder, file), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => setter(accept(data) ? data : null))
        .catch(() => setter(null));
    load('steps.json', setSteps, Array.isArray);
    load('screens.json', setScreens, Array.isArray);
    // goal_result.json exists only for goal-mode runs (test cases with an Expected line).
    load('goal_result.json', setGoal, (d) => !!d && !Array.isArray(d) && typeof d === 'object');
  }, [folder]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const res = await fetch(`${API_URL}/runs-list`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRuns(await res.json());
    } catch (err) {
      setHistoryError('Could not load run history. Confirm the backend is running and has the /runs-list endpoint.');
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'history') loadHistory();
  }, [tab, loadHistory]);

  const openRun = async (name) => {
    try {
      const res = await fetch(runUrl(name, 'result.json'), { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setElapsed(null);
      setResult({ ...data, run_folder: `storage/runs/${name}` });
      setTab('test');
    } catch (err) {
      setHistoryError(`Could not load ${name}. Its result.json may be missing.`);
    }
  };

  const handleUpload = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    setUploadState('uploading');
    setApkName(file.name);
    setFormError('');
    const formData = new FormData();
    formData.append('file', file);
    try {
      const res = await fetch(`${API_URL}/upload-apk`, { method: 'POST', body: formData });
      const data = await res.json();
      setApkPath(data.path);
      setUploadState('done');
    } catch (err) {
      setUploadState('error');
    }
  };

  const handleRunTest = async () => {
    if (!apkPath) {
      setFormError('Upload an APK first.');
      return;
    }
    if (!instruction.trim()) {
      setFormError('Write a test case or test instruction first.');
      return;
    }
    setFormError('');
    setRunning(true);
    setResult(null);
    setElapsed(null);
    const started = Date.now();
    const formData = new FormData();
    formData.append('apk_path', apkPath);
    formData.append('instruction', instruction);
    try {
      const res = await fetch(`${API_URL}/run-test`, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(900000),
      });
      if (!res.ok) throw new Error(await errorText(res));
      setResult(await res.json());
    } catch (err) {
      console.error('run-test failed:', err);
      setResult({ status: 'failed', error: err.name === 'Error' ? err.message : `${err.name}: ${err.message}` });
    } finally {
      setElapsed((Date.now() - started) / 1000);
      setRunning(false);
    }
  };

  const navClass = (name) =>
    `flex items-center h-11 px-3 rounded-lg text-sm text-left ${
      tab === name ? 'bg-blue-50 text-blue-900 font-semibold' : 'text-slate-700 font-medium hover:bg-slate-100'
    }`;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 lg:flex">
      <aside className="bg-white border-b border-slate-200 lg:border-b-0 lg:border-r lg:w-60 lg:shrink-0 lg:min-h-screen print:hidden">
        <div className="p-4 lg:p-5 flex flex-wrap items-center gap-x-6 gap-y-3 lg:flex-col lg:items-stretch lg:gap-6">
          <div className="flex items-center gap-2.5 px-1">
            <svg aria-hidden="true" width="28" height="28" viewBox="0 0 28 28">
              <rect width="28" height="28" rx="7" fill="#2563EB" />
              <path d="M8 9l6 11 6-11" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <div>
              <p className="text-lg font-semibold tracking-tight leading-tight">VeroFlow</p>
              <p className="text-xs text-slate-600 leading-tight hidden lg:block">Automated Android testing</p>
            </div>
          </div>
          <nav aria-label="Main" className="flex gap-1 lg:flex-col">
            <button type="button" className={navClass('test')} aria-current={tab === 'test' ? 'page' : undefined} onClick={() => setTab('test')}>
              New test
            </button>
            <button type="button" className={navClass('suites')} aria-current={tab === 'suites' ? 'page' : undefined} onClick={() => setTab('suites')}>
              Test suites
            </button>
            <button type="button" className={navClass('history')} aria-current={tab === 'history' ? 'page' : undefined} onClick={() => setTab('history')}>
              Run history
            </button>
          </nav>
          {config && (
            <div className="hidden lg:block border border-slate-200 rounded-lg p-3 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-600 mb-2">Configuration</p>
              <dl className="space-y-1.5">
                {[
                  ['Device', config.device],
                  ['Model', config.llm_model || config.llm_provider],
                  ['Memory threshold', config.similarity_threshold],
                  ['Max steps', config.max_steps],
                ].map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-slate-600">{k}</dt>
                    <dd className="font-medium text-slate-900 break-words">{String(v)}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-2 text-xs font-semibold" style={{ color: config.busy ? '#1E40AF' : '#065F46' }}>{config.busy ? 'Device busy' : 'Device free'}</p>
            </div>
          )}
        </div>
      </aside>

      <main className="flex-1 min-w-0 px-5 py-6 lg:px-10 lg:py-8">
        <div className="max-w-6xl mx-auto space-y-6">
          {tab === 'suites' && (
            <SuitesTab apkPath={apkPath} apkName={apkName} uploadState={uploadState} onUpload={handleUpload} onOpenRun={openRun} />
          )}

          {tab === 'history' && (
            <HistoryTab runs={runs} loading={historyLoading} error={historyError} onOpen={openRun} onRefresh={loadHistory} />
          )}

          {tab === 'test' && (
            <>
              <div className="print:hidden">
              <Panel title="New test" subtitle="Upload the application and write the test case to execute">
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                  <div>
                    <label htmlFor="apk" className="block text-sm font-medium text-slate-800 mb-2">
                      Application package (APK)
                    </label>
                    <input
                      id="apk"
                      type="file"
                      accept=".apk"
                      onChange={handleUpload}
                      className="block w-full text-sm text-slate-900 bg-white border border-slate-300 rounded-lg p-2.5"
                    />
                    {uploadState === 'uploading' && <p className="text-sm text-slate-600 mt-2">Uploading {apkName}</p>}
                    {uploadState === 'done' && <p className="text-sm text-emerald-800 mt-2">Uploaded: {apkName}</p>}
                    {uploadState === 'error' && <p className="text-sm text-red-800 mt-2">Upload failed. Confirm the backend is running.</p>}
                  </div>
                  <div className="lg:col-span-2">
                    <label htmlFor="instruction" className="block text-sm font-medium text-slate-800 mb-2">
                      Test case
                    </label>
                    <textarea
                      id="instruction"
                      rows={5}
                      value={instruction}
                      onChange={(e) => setInstruction(e.target.value)}
                      placeholder={'HAB-02\nOpen the application, tap LOGIN and log in with the username and wrong_password from the test data.\nExpected: "Your email, username, or password are incorrect"; NOT "Dailies"'}
                      className="block w-full border border-slate-300 rounded-lg p-3 text-sm text-slate-900 bg-white placeholder-slate-500 leading-relaxed"
                    />
                    <p className="text-sm text-slate-600 mt-2">
                      A line starting with Expected runs goal mode. Text in quotes is checked as exact text; NOT means it must be absent.
                    </p>
                  </div>
                </div>
                <div className="mt-6 flex flex-wrap items-center gap-4">
                  <button
                    type="button"
                    onClick={handleRunTest}
                    disabled={running}
                    className="inline-flex items-center gap-2 h-11 px-6 rounded-lg bg-blue-700 text-white text-sm font-semibold hover:bg-blue-800 disabled:opacity-60"
                  >
                    {running && <span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />}
                    {running ? 'Executing on emulator' : 'Run test'}
                  </button>
                  {running && <p className="text-sm text-slate-600">Do not interact with the emulator while the test runs.</p>}
                  {formError && <p role="alert" className="text-sm text-red-800">{formError}</p>}
                </div>
              </Panel>
              </div>

              {result && (
                <RunView
                  key={folder || 'no-run'}
                  result={result}
                  steps={steps}
                  screens={screens}
                  goal={goal}
                  folder={folder}
                  elapsed={elapsed}
                  onPreview={setPreview}
                />
              )}
            </>
          )}
        </div>
      </main>

      {preview && (
        <button
          type="button"
          aria-label="Close preview"
          onClick={() => setPreview(null)}
          className="fixed inset-0 bg-black/70 flex items-center justify-center p-6 cursor-pointer z-50"
        >
          <img src={preview} alt="Screenshot preview" className="max-h-full rounded-lg shadow-xl" />
        </button>
      )}
    </div>
  );
}
