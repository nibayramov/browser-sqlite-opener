import { Braces, Check, Download, Upload } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CellValue, ColumnInfo } from '../../lib/sqlite/core/types';
import {
  bytesToSpacedHex,
  coerceEditedCellValue,
  createBlobImageObjectUrl,
  detectColumnEditType,
  detectValueType,
  HEX_PREVIEW_BYTES,
  INLINE_HEX_EDIT_LIMIT,
  looksLikeJson,
  tryPrettyJson,
  type ValueEditType,
} from '../../services/cellCodec';
import { downloadBinaryBytes } from '../../services/exportService';
import { Modal } from '../../ui/Modal';

export interface InspectedCell {
  column: string;
  colIndex: number;
  originalRowIndex: number;
  displayRowNumber: number;
  value: CellValue;
}

interface CellInspectorModalProps {
  inspected: InspectedCell;
  editable: boolean;
  colMeta?: ColumnInfo;
  onClose: () => void;
  onSave?: (
    originalRowIndex: number,
    colIndex: number,
    newValue: CellValue,
  ) => Promise<void> | void;
}

export const CellInspectorModal = memo(function CellInspectorModal({
  inspected,
  editable,
  colMeta,
  onClose,
  onSave,
}: CellInspectorModalProps) {
  const blobFileInputRef = useRef<HTMLInputElement | null>(null);

  const primaryType = useMemo<Exclude<ValueEditType, 'NULL'>>(() => {
    if (inspected.value !== null) {
      const detected = detectValueType(inspected.value, colMeta);
      if (detected !== 'NULL') return detected;
    }
    return detectColumnEditType(colMeta);
  }, [inspected.value, colMeta]);

  const allowNull = !colMeta?.notnull || inspected.value === null;
  const [isNull, setIsNull] = useState<boolean>(() => inspected.value === null);
  const modalType: ValueEditType = isNull ? 'NULL' : primaryType;
  const [modalBlob, setModalBlob] = useState<Uint8Array | null>(() =>
    inspected.value instanceof Uint8Array ? inspected.value : null,
  );
  const [hexLoaded, setHexLoaded] = useState<boolean>(() =>
    inspected.value instanceof Uint8Array
      ? inspected.value.byteLength <= INLINE_HEX_EDIT_LIMIT
      : true,
  );
  const [modalDraft, setModalDraft] = useState<string>(() => {
    if (inspected.value === null) return '';
    if (inspected.value instanceof Uint8Array) {
      return inspected.value.byteLength <= INLINE_HEX_EDIT_LIMIT
        ? bytesToSpacedHex(inspected.value, INLINE_HEX_EDIT_LIMIT)
        : '';
    }
    return String(inspected.value);
  });
  const [modalError, setModalError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const imageBytes =
    modalBlob ??
    (inspected.value instanceof Uint8Array ? inspected.value : null);
  const [blobImageUrl, setBlobImageUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!imageBytes) {
      setBlobImageUrl(null);
      return;
    }
    const url = createBlobImageObjectUrl(imageBytes);
    setBlobImageUrl(url);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [imageBytes]);

  // O(1) prefix check instead of running JSON.parse + JSON.stringify on every keystroke
  const canFormatJson = modalType === 'TEXT' && looksLikeJson(modalDraft);

  const blobHexPreview = useMemo(() => {
    if (!modalBlob || hexLoaded || modalDraft !== '') return null;
    const hex = bytesToSpacedHex(modalBlob, HEX_PREVIEW_BYTES);
    return modalBlob.byteLength > HEX_PREVIEW_BYTES ? `${hex} ...` : hex;
  }, [modalBlob, hexLoaded, modalDraft]);

  const readOnlyDisplay = useMemo(() => {
    if (inspected.value === null) return 'NULL';
    if (inspected.value instanceof Uint8Array) {
      const hex = bytesToSpacedHex(inspected.value, HEX_PREVIEW_BYTES);
      const suffix =
        inspected.value.byteLength > HEX_PREVIEW_BYTES ? ' ...' : '';
      return `BLOB (${inspected.value.byteLength.toLocaleString()} bytes)\n\nHex preview:\n${hex}${suffix}`;
    }
    if (typeof inspected.value === 'string') {
      return tryPrettyJson(inspected.value) ?? inspected.value;
    }
    return String(inspected.value);
  }, [inspected.value]);

  const handleFormatJson = () => {
    const pretty = tryPrettyJson(modalDraft);
    if (pretty !== null) {
      setModalDraft(pretty);
      setModalError(null);
    } else {
      setModalError('Content is not valid JSON.');
    }
  };

  const handleSave = async () => {
    if (!onSave) return;
    setSaving(true);
    setModalError(null);
    try {
      const nextVal = coerceEditedCellValue(modalType, modalDraft, modalBlob, {
        preserveBlobIfBlank: !hexLoaded,
      });
      await onSave(inspected.originalRowIndex, inspected.colIndex, nextVal);
      onClose();
    } catch (err) {
      setModalError(
        err instanceof Error ? err.message : 'Failed to save cell.',
      );
      setSaving(false);
    }
  };

  return (
    <Modal
      title={
        <>
          <strong>{inspected.column}</strong>
          <span className="meta-pill">Row #{inspected.displayRowNumber}</span>
          <span className="meta-pill">{primaryType}</span>
        </>
      }
      size="md"
      onClose={onClose}
    >
      {editable && onSave ? (
        <div className="flex flex-col gap-3 overflow-y-auto p-3.5">
          {modalType === 'NULL' ? (
            <div className="rounded-md border border-dashed border-border bg-bg p-5 text-center text-text-muted">
              This cell will be saved as SQL <code>NULL</code>.
            </div>
          ) : modalType === 'BLOB' ? (
            <div className="flex flex-col gap-2.5">
              {blobImageUrl && (
                <div className="rounded-md bg-bg-subtle p-2 text-center">
                  <img
                    src={blobImageUrl}
                    alt={`${inspected.column} preview`}
                    className="mx-auto max-h-[200px] max-w-full rounded object-contain"
                  />
                </div>
              )}
              {modalBlob && !hexLoaded && modalDraft === '' && (
                <div className="flex flex-col gap-2 rounded-md border border-dashed border-border bg-bg p-3 text-text-muted">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span>
                      Binary BLOB ({modalBlob.byteLength.toLocaleString()}{' '}
                      bytes) — showing first{' '}
                      {Math.min(
                        HEX_PREVIEW_BYTES,
                        modalBlob.byteLength,
                      ).toLocaleString()}{' '}
                      bytes
                    </span>
                    <button
                      type="button"
                      className="chip-btn"
                      onClick={() => {
                        setModalDraft(
                          bytesToSpacedHex(modalBlob, modalBlob.byteLength),
                        );
                        setHexLoaded(true);
                      }}
                    >
                      Load full hex
                    </button>
                  </div>
                  {blobHexPreview && (
                    <pre className="m-0 max-h-28 overflow-auto whitespace-pre-wrap break-all rounded bg-bg-subtle p-2 font-mono text-[11px] leading-relaxed text-text">
                      {blobHexPreview}
                    </pre>
                  )}
                </div>
              )}
              <textarea
                className="w-full resize-y rounded-md border border-border bg-bg p-2.5 font-mono text-xs leading-relaxed text-text outline-none focus:border-accent"
                rows={6}
                placeholder={
                  modalBlob && !hexLoaded
                    ? 'Leave blank to keep current BLOB, or type hex bytes to overwrite (e.g. 48 65 6C 6C 6F)'
                    : "Hex bytes (e.g. 48 65 6C 6C 6F) or X'48656C6C6F'"
                }
                value={modalDraft}
                onChange={(e) => setModalDraft(e.target.value)}
                spellCheck={false}
              />
            </div>
          ) : (
            <textarea
              className="w-full resize-y rounded-md border border-border bg-bg p-2.5 font-mono text-xs leading-relaxed text-text outline-none focus:border-accent"
              rows={8}
              value={modalDraft}
              onChange={(e) => setModalDraft(e.target.value)}
              spellCheck={false}
            />
          )}

          {modalError && (
            <div className="rounded-md bg-danger-bg px-2.5 py-2 text-xs text-danger">
              {modalError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {allowNull && (
                <button
                  type="button"
                  className={`btn-secondary btn-sm ${
                    isNull
                      ? 'border-accent/60 bg-accent/15 text-text'
                      : 'text-text-muted hover:text-text'
                  }`}
                  onClick={() => {
                    setIsNull((prev) => !prev);
                    setModalError(null);
                  }}
                >
                  {isNull ? 'Edit Value' : 'Set NULL'}
                </button>
              )}
              {canFormatJson && (
                <button
                  type="button"
                  className="btn-secondary btn-sm text-text-muted hover:text-text"
                  onClick={handleFormatJson}
                >
                  <Braces size={13} />
                  Format JSON
                </button>
              )}
              {modalType === 'BLOB' && (
                <>
                  <input
                    ref={blobFileInputRef}
                    type="file"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      const buf = new Uint8Array(await file.arrayBuffer());
                      const canLoadInline =
                        buf.byteLength <= INLINE_HEX_EDIT_LIMIT;
                      setModalBlob(buf);
                      setHexLoaded(canLoadInline);
                      setModalDraft(
                        canLoadInline
                          ? bytesToSpacedHex(buf, INLINE_HEX_EDIT_LIMIT)
                          : '',
                      );
                      setModalError(null);
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary btn-sm text-text-muted hover:text-text"
                    onClick={() => blobFileInputRef.current?.click()}
                  >
                    <Upload size={13} />
                    Upload
                  </button>
                  {modalBlob && modalBlob.byteLength > 0 && (
                    <button
                      type="button"
                      className="btn-secondary btn-sm text-text-muted hover:text-text"
                      onClick={() =>
                        downloadBinaryBytes(
                          modalBlob,
                          `${inspected.column}_row${inspected.displayRowNumber}.bin`,
                        )
                      }
                    >
                      <Download size={13} />
                      Download
                    </button>
                  )}
                </>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-secondary btn-sm"
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={saving}
                onClick={handleSave}
              >
                <Check size={14} />
                {saving ? 'Saving...' : 'Save Cell'}
              </button>
            </div>
          </div>
        </div>
      ) : inspected.value instanceof Uint8Array ? (
        <div className="flex flex-col gap-3 overflow-y-auto p-3.5">
          {blobImageUrl && (
            <div className="rounded-md bg-bg-subtle p-2 text-center">
              <img
                src={blobImageUrl}
                alt={`${inspected.column} preview`}
                className="mx-auto max-h-[200px] max-w-full rounded object-contain"
              />
            </div>
          )}
          <pre className="m-0 overflow-auto whitespace-pre-wrap break-words p-3.5 font-mono text-xs leading-relaxed">
            {readOnlyDisplay}
          </pre>
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() =>
                downloadBinaryBytes(
                  inspected.value as Uint8Array,
                  `${inspected.column}_row${inspected.displayRowNumber}.bin`,
                )
              }
            >
              <Download size={14} />
              Download BLOB
            </button>
          </div>
        </div>
      ) : (
        <pre className="m-0 overflow-auto whitespace-pre-wrap break-words p-3.5 font-mono text-xs leading-relaxed">
          {readOnlyDisplay}
        </pre>
      )}
    </Modal>
  );
});
