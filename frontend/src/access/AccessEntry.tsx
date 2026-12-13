import { useEffect, useLayoutEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { catalog, type API, type Catalog } from "./catalog";
import { PolicyEditor } from "./PolicyEditor";
import { Report } from "./Report";
import "./access.css";

type Props = {
  api: API;
  focusId?: string;
  report?: boolean;
  brief?: boolean;
  onOpen?: () => void;
  onClose?: () => void;
};
export function AccessEntry(props: Props) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        type="button"
        ref={button}
        aria-haspopup="dialog"
        role={props.focusId ? "menuitem" : undefined}
        className={
          props.brief
            ? "primary"
            : props.focusId
              ? "cd-menu-item"
              : "cd-dock-quick-chip"
        }
        onClick={() => {
          props.onOpen?.();
          setOpen(true);
        }}
      >
        {props.brief
          ? "准备日报或周报"
          : props.report
            ? "准备报告"
            : "知悉范围"}
      </button>
      {open &&
        createPortal(
          <AccessDialog
            {...props}
            close={() => {
              setOpen(false);
              button.current?.focus();
              props.onClose?.();
            }}
          />,
          document.body,
        )}
    </>
  );
}
function AccessDialog({
  api,
  focusId,
  report,
  brief,
  close,
}: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<Catalog>();
  const [error, setError] = useState("");
  const [revision, retry] = useState(0);
  const [applying, setApplying] = useState(false);
  const [savedProject, setSavedProject] = useState<string>();
  const [saved, setSaved] = useState(false);
  function fail(message = "暂时无法核对权限，原预览已失效。请重新核对。") {
    setApplying(false);
    setData(undefined);
    setError(message);
    setSaved(false);
  }
  function load(applied: boolean) {
    setApplying(false);
    setData(undefined);
    setError("");
    setSaved(applied);
    retry((n) => n + 1);
  }
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    let live = true;
    api
      .AccessCatalog()
      .then(catalog)
      .then((value) => {
        if (live) setData(value);
      })
      .catch(() => {
        if (live) fail();
      });
    return () => {
      live = false;
    };
  }, [api, revision]);
  useEffect(() => {
    if (!data) return;
    let live = true;
    const check = () => {
      api
        .AccessCatalog()
        .then((next) => {
          if (
            live &&
            (next.draft.version !== data.draft.version ||
              next.channel !== data.channel)
          )
            fail("权限已变化，原预览已失效。请重新核对。");
        })
        .catch(() => {
          if (live) fail();
        });
    };
    const hide = () => {
      if (document.hidden) fail();
    };
    const withdraw = () => fail("已隐藏报告，请重新核对权限。");
    if (report) window.addEventListener("blur", withdraw);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", hide);
    return () => {
      live = false;
      window.removeEventListener("blur", withdraw);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [api, data, report]);
  useLayoutEffect(() => {
    if (error)
      dialog.current?.querySelector<HTMLElement>('[role="alert"]')?.focus();
  }, [error]);
  const Editor = report ? Report : PolicyEditor;
  return (
    <dialog
      className="access"
      ref={dialog}
      aria-label={report ? "准备报告" : "知悉范围"}
      onCancel={(e) => {
        e.preventDefault();
        if (!applying) close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="access-top">
        <small>Personal Agent</small>
        <button disabled={applying} onClick={close}>
          关闭
        </button>
      </div>
      {error ? (
        <>
          <p role="alert" tabIndex={-1}>
            {error}
          </p>
          <button onClick={() => load(false)}>重新核对</button>
        </>
      ) : !data ? (
        <p role="status">正在核对权限…</p>
      ) : (
        <>
          {saved && <p role="status">已应用，已重新读取当前权限。</p>}
          <Editor
            brief={brief}
            api={api}
            onEdit={() => setSaved(false)}
            applying={() => setApplying(true)}
            data={data}
            focusId={focusId}
            fail={fail}
            close={close}
            savedProject={saved ? savedProject : undefined}
            reload={(id) => {
              window.dispatchEvent(new Event("codesk:access-changed"));
              setSavedProject(id);
              load(true);
            }}
          />
        </>
      )}
    </dialog>
  );
}
