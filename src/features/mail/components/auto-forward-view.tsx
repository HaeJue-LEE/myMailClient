"use client";

import { type FormEvent, useState } from "react";
import {
  MailApiError,
  useAccount,
  useAccounts,
  useAutoForwardState,
  useClearAutoForwardLogs,
  useDeleteAutoForwardRule,
  useRunAutoForwardNow,
  useSaveAutoForwardRule,
  useSetAutoForwardInterval,
} from "@/features/mail/api";
import {
  AFTER_FORWARD_LABELS,
  type AfterForwardAction,
  AUTO_FORWARD_ACTIONS,
  AUTO_FORWARD_INTERVAL_OPTIONS,
  AUTO_FORWARD_NOTE,
  type AutoForwardRule,
  type AutoForwardRuleInput,
  ruleCriteriaSummary,
  validateForwardTargets,
} from "@/features/mail/auto-forward";
import { Icon } from "@/features/mail/components/icon";
import type { Account } from "@/features/mail/mail-accounts";
import { mailServerErrorText } from "@/features/mail/server-errors";

const BUTTON =
  "flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm hover:bg-foreground/10 disabled:opacity-50";
const INPUT =
  "w-full rounded-md border border-foreground/20 bg-transparent px-3 py-1.5 text-sm outline-none focus:border-foreground/60";

const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

type FormMode = { mode: "add" } | { mode: "edit"; rule: AutoForwardRule };

/** Manages filter-based automatic forwarding rules across all registered accounts. */
export function AutoForwardView() {
  const { data: state, isPending, isError, refetch } = useAutoForwardState();
  const { data: accounts = [] } = useAccounts();
  const { data: activeAccount } = useAccount();
  const saveRule = useSaveAutoForwardRule();
  const deleteRule = useDeleteAutoForwardRule();
  const setIntervalMutation = useSetAutoForwardInterval();
  const runNow = useRunAutoForwardNow();
  const clearLogs = useClearAutoForwardLogs();

  const [form, setForm] = useState<FormMode | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const rules = state?.rules ?? [];
  const logs = state?.logs ?? [];
  const activeCount = rules.filter((rule) => rule.enabled).length;
  const checking = Boolean(state?.checking || runNow.isPending);

  const accountById = new Map(accounts.map((account) => [account.id, account]));

  const toggleRule = (rule: AutoForwardRule) => {
    setNotice(null);
    saveRule.mutate({
      id: rule.id,
      name: rule.name,
      sourceAccountId: rule.sourceAccountId,
      forwardTo: rule.forwardTo,
      criteria: rule.criteria,
      includeAttachments: rule.includeAttachments,
      afterForward: rule.afterForward,
      enabled: !rule.enabled,
    });
  };

  return (
    <div>
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-foreground/10 bg-background px-4 py-2.5">
        <h1 className="text-base font-semibold">자동 전달</h1>
        {rules.length > 0 && (
          <span className="text-sm opacity-60">
            활성 {activeCount} / {rules.length}개
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {state && (
            <label className="flex items-center gap-1.5 text-xs opacity-80">
              <span>확인 주기</span>
              <select
                aria-label="자동 전달 메일 확인 주기"
                value={state.intervalSeconds}
                disabled={setIntervalMutation.isPending}
                onChange={(event) => {
                  setNotice(null);
                  setIntervalMutation.mutate(Number(event.target.value));
                }}
                className="h-8 rounded-md border border-foreground/20 bg-background px-2 text-xs outline-none focus:border-foreground/60"
              >
                {AUTO_FORWARD_INTERVAL_OPTIONS.map((option) => (
                  <option key={option.seconds} value={option.seconds}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            disabled={checking || activeCount === 0}
            onClick={() => {
              setNotice(null);
              runNow.mutate(undefined, {
                onSuccess: () => setNotice("새 수신 메일 확인을 완료했습니다."),
              });
            }}
            className={`${BUTTON} border border-foreground/20`}
          >
            <Icon name="refresh" className={checking ? "animate-spin" : undefined} />
            {checking ? "확인 중…" : "지금 확인"}
          </button>
          <button
            type="button"
            disabled={accounts.length === 0}
            onClick={() => {
              setNotice(null);
              setForm({ mode: "add" });
            }}
            className="flex shrink-0 items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background disabled:opacity-50"
          >
            <Icon name="forward" />
            규칙 추가
          </button>
        </div>
      </div>

      <div className="max-w-4xl space-y-5 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs opacity-60">
          <p>{AUTO_FORWARD_NOTE}</p>
          {state?.lastCheckedAt && (
            <span className="shrink-0 tabular-nums">
              마지막 확인: {timeFormat.format(state.lastCheckedAt)}
            </span>
          )}
        </div>

        {notice && (
          <p role="status" className="rounded-md bg-foreground/5 px-3 py-2 text-sm">
            {notice}
          </p>
        )}
        {(saveRule.isError || deleteRule.isError || setIntervalMutation.isError || runNow.isError) && (
          <p role="alert" className="text-sm text-red-600">
            작업을 완료하지 못했습니다. 입력 값과 계정 상태를 확인한 뒤 다시 시도해 주세요.
          </p>
        )}

        {form && (
          <RuleForm
            key={form.mode === "edit" ? form.rule.id : "new"}
            accounts={accounts}
            defaultAccountId={activeAccount?.id ?? accounts[0]?.id ?? ""}
            editing={form.mode === "edit" ? form.rule : undefined}
            saving={saveRule.isPending}
            onCancel={() => setForm(null)}
            onSubmit={(input) => {
              setNotice(null);
              saveRule.mutate(input, {
                onSuccess: () => {
                  setForm(null);
                  setNotice(
                    form.mode === "edit"
                      ? "자동 전달 규칙을 수정했습니다."
                      : "자동 전달 규칙을 추가했습니다.",
                  );
                },
              });
            }}
          />
        )}

        <section aria-labelledby="rules-heading" className="space-y-2">
          <h2 id="rules-heading" className="text-sm font-semibold">
            전달 규칙
          </h2>
          {isPending ? (
            <p className="text-sm opacity-60">불러오는 중…</p>
          ) : isError ? (
            <div role="alert" className="space-y-2 text-sm">
              <p className="text-red-600">자동 전달 설정을 불러오지 못했습니다.</p>
              <button
                type="button"
                onClick={() => void refetch()}
                className={`${BUTTON} border border-foreground/20`}
              >
                다시 시도
              </button>
            </div>
          ) : rules.length === 0 ? (
            <p className="rounded-md border border-dashed border-foreground/20 py-8 text-center text-sm opacity-60">
              등록된 자동 전달 규칙이 없습니다. 오른쪽 위 <b>규칙 추가</b>를 눌러 수신 메일
              필터와 전달할 메일 계정을 설정해 보세요.
            </p>
          ) : (
            <ul className="divide-y divide-foreground/10 rounded-md border border-foreground/15">
              {rules.map((rule) => {
                const sourceMissing = !accountById.has(rule.sourceAccountId);
                const confirming = confirmDeleteId === rule.id;
                return (
                  <li key={rule.id} className="space-y-2 px-4 py-3">
                    <div className="flex flex-wrap items-start gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                              rule.enabled
                                ? "bg-foreground text-background"
                                : "bg-foreground/10 opacity-60"
                            }`}
                          >
                            {rule.enabled ? "켜짐" : "꺼짐"}
                          </span>
                          <p className="truncate text-sm font-medium">
                            {rule.name || ruleCriteriaSummary(rule.criteria)}
                          </p>
                          {sourceMissing && (
                            <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-xs text-red-600">
                              삭제된 계정
                            </span>
                          )}
                        </div>
                        <p className="text-xs opacity-80">
                          <span className="font-medium">{rule.sourceAccountEmail}</span>
                          {" → "}
                          <span className="font-medium">{rule.forwardTo.join(", ")}</span>
                        </p>
                        <p className="text-xs opacity-60">
                          조건: {ruleCriteriaSummary(rule.criteria)} ·{" "}
                          {rule.includeAttachments ? "첨부파일 포함" : "본문만 전달"} ·{" "}
                          전달 후 {AFTER_FORWARD_LABELS[rule.afterForward]}
                        </p>
                      </div>

                      {confirming ? (
                        <div className="flex items-center gap-2 text-sm">
                          <span>이 규칙을 삭제할까요?</span>
                          <button
                            type="button"
                            disabled={deleteRule.isPending}
                            onClick={() =>
                              deleteRule.mutate(rule.id, {
                                onSuccess: () => {
                                  setConfirmDeleteId(null);
                                  setNotice("자동 전달 규칙을 삭제했습니다.");
                                },
                              })
                            }
                            className="rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white disabled:opacity-50"
                          >
                            삭제
                          </button>
                          <button
                            type="button"
                            autoFocus
                            onClick={() => setConfirmDeleteId(null)}
                            className={BUTTON}
                          >
                            취소
                          </button>
                        </div>
                      ) : (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={saveRule.isPending || sourceMissing}
                            onClick={() => toggleRule(rule)}
                            className={`${BUTTON} border border-foreground/15`}
                          >
                            {rule.enabled ? "끄기" : "켜기"}
                          </button>
                          <button
                            type="button"
                            disabled={sourceMissing}
                            onClick={() => {
                              setNotice(null);
                              setForm({ mode: "edit", rule });
                            }}
                            className={BUTTON}
                          >
                            <Icon name="edit" />
                            수정
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(rule.id)}
                            className={`${BUTTON} text-red-600`}
                          >
                            <Icon name="trash" />
                            삭제
                          </button>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="logs-heading" className="space-y-2">
          <div className="flex items-center justify-between">
            <h2 id="logs-heading" className="text-sm font-semibold">
              최근 전달 이력
            </h2>
            {logs.length > 0 && (
              <button
                type="button"
                disabled={clearLogs.isPending}
                onClick={() => clearLogs.mutate()}
                className="text-xs underline opacity-60 hover:opacity-100 disabled:opacity-40"
              >
                기록 지우기
              </button>
            )}
          </div>
          {logs.length === 0 ? (
            <p className="rounded-md border border-foreground/10 px-4 py-6 text-center text-xs opacity-60">
              아직 자동 전달된 메일 기록이 없습니다.
            </p>
          ) : (
            <ul className="divide-y divide-foreground/10 rounded-md border border-foreground/15">
              {logs.map((entry) => {
                const reason = entry.error
                  ? mailServerErrorText(new MailApiError(entry.error as never))
                  : null;
                return (
                  <li key={entry.id} className="space-y-0.5 px-4 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 font-medium ${
                          entry.status === "sent"
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                            : "bg-red-500/15 text-red-700 dark:text-red-400"
                        }`}
                      >
                        {entry.status === "sent" ? "전달됨" : "실패"}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-medium">
                        {entry.subject || "(제목 없음)"}
                      </span>
                      <span className="shrink-0 tabular-nums opacity-60">
                        {timeFormat.format(entry.at)}
                      </span>
                    </div>
                    <p className="truncate opacity-70">
                      [{entry.ruleName}] {entry.from} ({entry.sourceAccountEmail}) →{" "}
                      {entry.forwardTo.join(", ")}
                    </p>
                    {entry.status === "failed" && (
                      <p className="text-red-600">
                        {reason ?? "전달하지 못했습니다. 계정 연결과 받는 주소를 확인해 주세요."}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function RuleForm({
  accounts,
  defaultAccountId,
  editing,
  saving,
  onSubmit,
  onCancel,
}: {
  accounts: readonly Account[];
  defaultAccountId: string;
  editing?: AutoForwardRule;
  saving: boolean;
  onSubmit: (input: AutoForwardRuleInput) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [sourceAccountId, setSourceAccountId] = useState(
    editing?.sourceAccountId ?? defaultAccountId,
  );
  const [forwardToText, setForwardToText] = useState(editing?.forwardTo.join(", ") ?? "");
  const [from, setFrom] = useState(editing?.criteria.from ?? "");
  const [to, setTo] = useState(editing?.criteria.to ?? "");
  const [subject, setSubject] = useState(editing?.criteria.subject ?? "");
  const [body, setBody] = useState(editing?.criteria.body ?? "");
  const [exclude, setExclude] = useState(editing?.criteria.exclude ?? "");
  const [hasAttachment, setHasAttachment] = useState(Boolean(editing?.criteria.hasAttachment));
  const [includeAttachments, setIncludeAttachments] = useState(
    editing?.includeAttachments ?? true,
  );
  const [afterForward, setAfterForward] = useState<AfterForwardAction>(
    editing?.afterForward ?? "keep",
  );
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [error, setError] = useState<string | null>(null);

  const sourceAccount = accounts.find((account) => account.id === sourceAccountId);
  const otherAccounts = accounts.filter(
    (account) => account.email.toLowerCase() !== sourceAccount?.email.toLowerCase(),
  );
  const isPop3 = sourceAccount?.kind === "pop3";

  const addQuickTarget = (email: string) => {
    const existing = forwardToText
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (existing.some((item) => item.toLowerCase() === email.toLowerCase())) return;
    setForwardToText([...existing, email].join(", "));
    setError(null);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!sourceAccount) {
      setError("수신 메일을 확인할 계정을 선택해 주세요.");
      return;
    }
    const targets = validateForwardTargets(forwardToText, sourceAccount.email);
    if (targets.invalid.length > 0) {
      setError(`올바르지 않은 메일 주소입니다: ${targets.invalid.join(", ")}`);
      return;
    }
    if (targets.selfTargeted.length > 0) {
      setError("수신 계정과 같은 주소로는 자동 전달할 수 없습니다.");
      return;
    }
    if (targets.valid.length === 0) {
      setError("전달할 메일 주소를 하나 이상 입력해 주세요.");
      return;
    }
    setError(null);
    onSubmit({
      ...(editing ? { id: editing.id } : {}),
      name: name.trim(),
      sourceAccountId: sourceAccount.id,
      forwardTo: targets.valid,
      criteria: {
        from: from.trim() || undefined,
        to: to.trim() || undefined,
        subject: subject.trim() || undefined,
        body: body.trim() || undefined,
        exclude: exclude.trim() || undefined,
        hasAttachment: hasAttachment || undefined,
      },
      includeAttachments,
      afterForward: isPop3 && afterForward === "trash" ? "keep" : afterForward,
      enabled,
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-4 rounded-md border border-foreground/20 bg-foreground/[0.02] p-4"
    >
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">
          {editing ? "자동 전달 규칙 수정" : "새 자동 전달 규칙"}
        </h2>
        <button type="button" onClick={onCancel} className="text-xs underline opacity-60">
          닫기
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="af-name" className="mb-1 block text-xs font-medium">
            규칙 이름 (선택)
          </label>
          <input
            id="af-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="예: 세금계산서 회계팀 전달"
            maxLength={120}
            className={INPUT}
          />
        </div>
        <div>
          <label htmlFor="af-source" className="mb-1 block text-xs font-medium">
            수신 계정 (어느 계정의 메일을 확인할까요?)
          </label>
          <select
            id="af-source"
            value={sourceAccountId}
            onChange={(event) => {
              const nextId = event.target.value;
              setSourceAccountId(nextId);
              const nextAccount = accounts.find((account) => account.id === nextId);
              if (nextAccount?.kind === "pop3" && afterForward === "trash") {
                setAfterForward("keep");
              }
              setError(null);
            }}
            className={`${INPUT} bg-background`}
          >
            {accounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.email} ({account.kind.toUpperCase()})
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-1.5">
        <label htmlFor="af-forward-to" className="block text-xs font-medium">
          전달할 메일 주소 (쉼표로 여러 주소 입력 가능)
        </label>
        <input
          id="af-forward-to"
          type="text"
          value={forwardToText}
          onChange={(event) => {
            setForwardToText(event.target.value);
            setError(null);
          }}
          placeholder="other@example.com"
          className={INPUT}
        />
        {otherAccounts.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-xs">
            <span className="opacity-60">등록된 다른 계정 추가:</span>
            {otherAccounts.map((account) => (
              <button
                key={account.id}
                type="button"
                onClick={() => addQuickTarget(account.email)}
                className="rounded-full border border-foreground/20 px-2.5 py-0.5 hover:bg-foreground/10"
              >
                + {account.email}
              </button>
            ))}
          </div>
        )}
      </div>

      <fieldset className="space-y-3 rounded-md border border-foreground/15 p-3">
        <legend className="px-1 text-xs font-semibold">
          필터 조건 (비워 둔 조건은 무시 · 쉼표로 구분하면 하나라도 일치 시 전달)
        </legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="af-from" className="mb-1 block text-xs font-medium">
              보낸사람 포함
            </label>
            <input
              id="af-from"
              type="text"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              placeholder="예: @company.com, kim@example.com"
              className={INPUT}
            />
          </div>
          <div>
            <label htmlFor="af-to" className="mb-1 block text-xs font-medium">
              받는사람/참조 포함
            </label>
            <input
              id="af-to"
              type="text"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              placeholder="예: sales@company.com"
              className={INPUT}
            />
          </div>
          <div>
            <label htmlFor="af-subject" className="mb-1 block text-xs font-medium">
              제목 포함
            </label>
            <input
              id="af-subject"
              type="text"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder="예: 견적서, 세금계산서"
              className={INPUT}
            />
          </div>
          <div>
            <label htmlFor="af-body" className="mb-1 block text-xs font-medium">
              본문 포함
            </label>
            <input
              id="af-body"
              type="text"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="예: 긴급, 입금 확인"
              className={INPUT}
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="af-exclude" className="mb-1 block text-xs font-medium">
              제외 단어 (제목이나 본문에 포함되면 전달하지 않음)
            </label>
            <input
              id="af-exclude"
              type="text"
              value={exclude}
              onChange={(event) => setExclude(event.target.value)}
              placeholder="예: 광고, 뉴스레터, 자동응답"
              className={INPUT}
            />
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={hasAttachment}
            onChange={(event) => setHasAttachment(event.target.checked)}
          />
          첨부파일이 있는 메일만 전달
        </label>
      </fieldset>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={includeAttachments}
            onChange={(event) => setIncludeAttachments(event.target.checked)}
          />
          첨부파일 함께 전달
        </label>
        <label className="flex items-center gap-2">
          <span className="text-xs font-medium">전달 후 원본:</span>
          <select
            aria-label="전달 후 원본 처리"
            value={afterForward}
            onChange={(event) => setAfterForward(event.target.value as AfterForwardAction)}
            className="h-8 rounded-md border border-foreground/20 bg-background px-2 text-xs outline-none focus:border-foreground/60"
          >
            {AUTO_FORWARD_ACTIONS.map((action) => (
              <option key={action} value={action} disabled={isPop3 && action === "trash"}>
                {AFTER_FORWARD_LABELS[action]}
                {isPop3 && action === "trash" ? " (POP3 미지원)" : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          규칙 활성화
        </label>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={saving}
          className="rounded-md bg-foreground px-4 py-1.5 text-sm font-medium text-background disabled:opacity-50"
        >
          {saving ? "저장 중…" : editing ? "수정 저장" : "규칙 저장"}
        </button>
        <button type="button" onClick={onCancel} className={BUTTON}>
          취소
        </button>
      </div>
    </form>
  );
}
