import { T, useGT } from "gt-react";
import type { RoomFileRoot, RoomFileList, RoomFileRead, RoomFileGit } from "@t3tools/contracts";
import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { useRoomQuery } from "./useRoomQuery";
import { ArrowUp, FileText, Folder, GitBranch } from "lucide-react";
import { useState } from "react";
import { StyledDiffCodeView } from "../../components/diffs/StyledDiffCodeView";
import { useTheme } from "../../hooks/useTheme";
import type { RoomClient } from "./api";
import styles from "./rooms.module.css";

export function RoomFilesPanel({ client, base }: { client: RoomClient; base: string }) {
  const gt = useGT();
  const roots = useRoomQuery<Array<typeof RoomFileRoot.Type>>(client, base + "/files/roots");
  const [rootKey, setRootKey] = useState("");
  const [directory, setDirectory] = useState("");
  const [cursor, setCursor] = useState(0);
  const [file, setFile] = useState("");
  const [changes, setChanges] = useState(false);
  const root = rootKey || roots.data?.[0]?.key || "";
  const endpoint = (action: string, query: Record<string, string>) =>
    `${base}/files/${action}?${new URLSearchParams({ root, ...query })}`;
  const listing = useRoomQuery<typeof RoomFileList.Type>(
    client,
    root && !changes ? endpoint("list", { path: directory, cursor: String(cursor) }) : null,
  );
  const document = useRoomQuery<typeof RoomFileRead.Type>(
    client,
    root && file && !changes ? endpoint("read", { path: file }) : null,
  );
  const status = useRoomQuery<typeof RoomFileGit.Type>(
    client,
    root && changes ? endpoint("git", {}) : null,
  );
  const diff = useRoomQuery<typeof RoomFileGit.Type>(
    client,
    root && file && changes ? endpoint("git", { path: file }) : null,
  );
  const navigate = (path: string) => {
    setDirectory(path);
    setCursor(0);
    setFile("");
  };
  const nextCursor = listing.data?.nextCursor;
  const error =
    roots.error ?? (changes ? (status.error ?? diff.error) : (listing.error ?? document.error));
  return (
    <section className={styles["rooms-files"]} aria-label={gt`Files & Changes`}>
      <header>
        <select
          aria-label={gt`Project root`}
          value={root}
          onChange={(event) => {
            setRootKey(event.target.value);
            navigate("");
          }}
        >
          {roots.data?.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.name}
            </option>
          ))}
        </select>
        <button
          aria-pressed={!changes}
          onClick={() => {
            setChanges(false);
            setFile("");
          }}
        >
          <Folder size={16} /> <T>Files</T>
        </button>
        <button
          aria-pressed={changes}
          onClick={() => {
            setChanges(true);
            setFile("");
          }}
        >
          <GitBranch size={16} /> <T>Changes</T>
        </button>
        <button
          onClick={() => {
            if (changes) {
              void status.refetch();
              if (file) void diff.refetch();
            } else {
              void listing.refetch();
              if (file) void document.refetch();
            }
          }}
          disabled={!root}
        >
          <T>Refresh</T>
        </button>
      </header>
      {error && (
        <p role="alert" className={styles["rooms-error"]}>
          {error.message}
        </p>
      )}
      <div className={styles["rooms-files-body"]}>
        <nav aria-label={changes ? gt`Changed files` : gt`Project files`}>
          {changes ? (
            <>
              {status.data?.entries.map((entry) => (
                <button
                  key={entry.path}
                  aria-pressed={file === entry.path}
                  onClick={() => setFile(entry.path)}
                >
                  <code>{entry.status}</code> {entry.path}
                </button>
              ))}
              {status.data?.entries.length === 0 && (
                <p>
                  <T>No changes.</T>
                </p>
              )}
              {status.data?.truncated && (
                <p>
                  <T>Git status truncated.</T>
                </p>
              )}
            </>
          ) : (
            <>
              {directory && (
                <button onClick={() => navigate(directory.split("/").slice(0, -1).join("/"))}>
                  <ArrowUp size={16} /> <T>Parent directory</T>
                </button>
              )}
              <p>{directory || gt`Project root`}</p>
              {listing.data?.entries.map((entry) => (
                <button
                  key={entry.path}
                  aria-pressed={file === entry.path}
                  onClick={() =>
                    entry.kind === "directory" ? navigate(entry.path) : setFile(entry.path)
                  }
                >
                  {entry.kind === "directory" ? <Folder size={16} /> : <FileText size={16} />}{" "}
                  {entry.name}
                </button>
              ))}
              {cursor > 0 && (
                <button onClick={() => setCursor(cursor - 100)}>
                  <T>Previous page</T>
                </button>
              )}
              {nextCursor != null && (
                <button onClick={() => setCursor(nextCursor)}>
                  <T>Next page</T>
                </button>
              )}
            </>
          )}
        </nav>
        <div className={styles["rooms-file-view"]}>
          {file ? (
            <h2>{file}</h2>
          ) : (
            <p>{changes ? gt`Select a changed file.` : gt`Select a file to preview.`}</p>
          )}
          {!changes && document.data && (
            <>
              {document.data.truncated && (
                <p>
                  <T>Showing the first 256 KiB.</T>
                </p>
              )}
              <pre>{document.data.text}</pre>
            </>
          )}
          {changes && diff.data && (
            <>
              {diff.data.truncated && (
                <p>
                  <T>Git output truncated.</T>
                </p>
              )}
              <RoomPatch title={gt`Staged`} patch={diff.data.staged} />
              <RoomPatch title={gt`Unstaged`} patch={diff.data.unstaged} />
              {!diff.data.staged && !diff.data.unstaged && (
                <p>
                  <T>No patch available for this file.</T>
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function RoomPatch({ title, patch }: { title: string; patch: string }) {
  const { resolvedTheme } = useTheme();
  if (!patch) return null;
  let files: FileDiffMetadata[];
  try {
    files = parsePatchFiles(patch)
      .flatMap((entry) => entry.files)
      .filter((entry) => entry.hunks.length);
  } catch {
    files = [];
  }
  return (
    <section>
      <h3>{title}</h3>
      {files.length ? (
        <StyledDiffCodeView
          className="h-80 w-full"
          items={files.map((fileDiff, index) => ({ id: String(index), type: "diff", fileDiff }))}
          options={{
            theme: resolvedTheme === "dark" ? "pierre-dark" : "pierre-light",
            diffStyle: "unified",
          }}
        />
      ) : (
        <p>
          <T>No text patch available.</T>
        </p>
      )}
    </section>
  );
}
