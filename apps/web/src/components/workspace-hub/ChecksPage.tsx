// Every check run of every project: the runs on the left with their length drawn, one of them taken
// apart on the right. The address holds what is open, so a link shows someone the same thing.
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useState } from "react";

import { CheckList, ListControls } from "./checks/CheckList";
import { RunDetail } from "./checks/RunDetail";
import { useCheckRun, useChecksList, type ChecksSearch } from "./checks/useChecks";
import { ago } from "./telemetry/format";
import { WallPage } from "./wall/WallPage";

const PAGE = 100;

export function ChecksPage() {
  const search = useSearch({ from: "/_chat/checks" });
  const navigate = useNavigate();
  const [limit, setLimit] = useState(PAGE);
  const list = useChecksList(search, limit);
  const run = useCheckRun(search.run);
  const change = (next: Partial<Record<keyof ChecksSearch, string | number | undefined>>) => {
    if (!("run" in next)) setLimit(PAGE);
    void navigate({
      to: "/checks",
      search: (old) => ({ ...old, ...next }) as ChecksSearch,
      replace: !("run" in next),
    });
  };
  const { data } = list;
  const problems = data?.last?.problems ?? [];
  return (
    <WallPage
      page="checks"
      title="Checks"
      onRefresh={() => {
        list.refresh();
        run.refresh();
      }}
      notices={[
        ...(list.failed ? ["T3's server did not answer. These are the last runs it sent."] : []),
        ...(problems.length ? [`GitHub could not be read in full: ${problems[0]}`] : []),
      ]}
      list={
        <>
          <ListControls data={data} search={search} onChange={change} />
          <CheckList
            data={data}
            search={search}
            onChange={change}
            onMore={() => setLimit((n) => n + PAGE)}
          />
        </>
      }
      opened={Boolean(search.run)}
      onBack={() => change({ run: undefined })}
      footer={
        data ? (
          <>
            <span>{data.size.runs.toLocaleString("en-US")} runs kept</span>
            {data.size.waiting ? (
              <span>{data.size.waiting.toLocaleString("en-US")} older ones still being read</span>
            ) : null}
            <span>
              {data.collecting
                ? "asking GitHub now"
                : data.last
                  ? `GitHub asked ${ago(data.last.at, list.at)} ago`
                  : "GitHub not asked yet"}
            </span>
          </>
        ) : undefined
      }
    >
      {!search.run ? (
        <p className="p-6 text-sm text-muted-foreground">
          Pick a run to see where its time went. “Longest” puts the big ones first.
        </p>
      ) : run.data && run.current ? (
        <RunDetail
          key={run.data.run.id}
          run={run.data.run}
          around={run.data.around}
          onOpen={(id) => change({ run: id })}
        />
      ) : (
        <p className="p-6 text-sm text-muted-foreground">
          {run.failed ? "That run is not kept here." : "Reading the run…"}
        </p>
      )}
    </WallPage>
  );
}
