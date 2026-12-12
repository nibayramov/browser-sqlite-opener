import { useMemo, useRef, useState } from 'react';
import { Check, Download, Upload } from 'lucide-react';
import type { CellValue, ColumnInfo } from '../../lib/sqlite/core/types';
import {
  bytesToSpacedHex,
  coerceEditedCellValue,
  detectBlobImageDataUrl,
  detectValueType,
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
  onSave?: (originalRowIndex: number, colIndex: number, newValue: CellValue) => Promise<void> | void;
}

export function CellInspectorModal({
  inspected,
  editable,
  colMeta,
  onClose,
  onSave,
}: CellInspectorModalProps) {
  const blobFileInputRef = useRef<HTMLInputElement | null>(null);

  const [modalType, setModalType] = useState<ValueEditType>(() =>
    detectValueType(inspected.value, colMeta)
  );
  const [modalBlob, setModalBlob] = useState<Uint8Array | null>(() =>
    inspected.value instanceof Uint8Array ? inspected.value : null
  );
  const [modalDraft, setModalDraft] = useState<string>(() => {
    if (inspected.value === null) return '';
    if (inspected.value instanceof Uint8Array) {
      return inspected.value.byteLength <= 4096 ? bytesToSpacedHex(inspected.value, 4096) : '';
    }
    return String(inspected.value);
  });
  const [modalError, setModalError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const blobImageUrl = useMemo(() => {
    const bytes = modalBlob ?? (inspected.value instanceof Uint8Array ? inspected.value : null);
    return bytes ? detectBlobImageDataUrl(bytes) : null;
  }, [modalBlob, inspected.value]);

  const formattedJson = useMemo(() => {
    if (modalType !== 'TEXT') return null;
    return tryPrettyJson(modalDraft);
  }, [modalType, modalDraft]);

  const readOnlyDisplay = useMemo(() => {
    if (inspected.value === null) return 'NULL';
    if (inspected.value instanceof Uint8Array) {
      const hex = bytesToSpacedHex(inspected.value, 256);
      const suffix = inspected.value.byteLength > 256 ? ' ...' : '';
      return `BLOB (${inspected.value.byteLength.toLocaleString()} bytes)\n\nHex preview:\n${hex}${suffix}`;
    }
    if (typeof inspected.value === 'string') {
      return tryPrettyJson(inspected.value) ?? inspected.value;
    }
    return String(inspected.value);
  }, [inspected.value]);

  const handleSave = async () => {
    if (!onSave) return;
    setSaving(true);
    setModalError(null);
    try {
      const nextVal = coerceEditedCellValue(modalType, modalDraft, modalBlob);
      await onSave(inspected.originalRowIndex, inspected.colIndex, nextVal);
      onClose();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to save cell.');
      setSaving(false);
    }
  };

  return (
    <Modal
      title={
        <>
          <strong>{inspected.column}</strong>
          <span className="meta-pill">Row #{inspected.displayRowNumber}</span>
        </>
      }
      size="md"
      onClose={onClose}
    >
      {editable && onSave ? (
        <div className="modal-form">
          <div className="cell-type-bar">
            <div className="cell-type-tabs">
              {(['TEXT', 'INTEGER', 'REAL', 'BLOB', 'NULL'] as ValueEditType[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`chip-btn ${modalType === t ? 'chip-active' : ''}`}
                  onClick={() => {
                    setModalType(t);
                    setModalError(null);
                  }}
                >
                  {t}
                </button>
              ))}
            </div>
            {formattedJson && (
              <button
                type="button"
                className="chip-btn"
                onClick={() => setModalDraft(formattedJson)}
              >
                Format JSON
              </button>
            )}
            {modalType === 'BLOB' && (
              <div className="blob-toolbar-actions">
                <input
                  ref={blobFileInputRef}
                  type="file"
                  className="hidden-input"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const buf = new Uint8Array(await file.arrayBuffer());
                    setModalBlob(buf);
                    setModalDraft(buf.byteLength <= 4096 ? bytesToSpacedHex(buf, 4096) : '');
                    setModalError(null);
                  }}
                />
                <button
                  type="button"
                  className="chip-btn"
                  onClick={() => blobFileInputRef.current?.click()}
                >
                  <Upload size={12} />
                  Upload File
                </button>
                {modalBlob && modalBlob.byteLength > 0 && (
                  <button
                    type="button"
                    className="chip-btn"
                    onClick={() =>
                      downloadBinaryBytes(
                        modalBlob,
                        `${inspected.column}_row${inspected.displayRowNumber}.bin`
                      )
                    }
                  >
                    <Download size={12} />
                    Download
                  </button>
                )}
              </div>
            )}
          </div>

          {modalType === 'NULL' ? (
            <div className="null-editor-notice">
              This cell will be saved as SQL <code>NULL</code>.
            </div>
          ) : modalType === 'BLOB' ? (
            <div className="blob-editor-stack">
              {blobImageUrl && (
                <div className="blob-image-preview">
                  <img src={blobImageUrl} alt={`${inspected.column} preview`} />
                </div>
              )}
              {modalBlob && modalBlob.byteLength > 4096 && modalDraft === '' && (
                <div className="null-editor-notice">
                  Binary BLOB ({modalBlob.byteLength.toLocaleString()} bytes). Upload a file to
                  replace, or type hex bytes below to overwrite.
                </div>
              )}
              <textarea
                className="cell-editor-textarea"
                rows={6}
                placeholder="Hex bytes (e.g. 48 65 6C 6C 6F) or X'48656C6C6F'"
                value={modalDraft}
                onChange={(e) => setModalDraft(e.target.value)}
                spellCheck={false}
              />
            </div>
          ) : (
            <textarea
              className="cell-editor-textarea"
              rows={8}
              value={modalDraft}
              onChange={(e) => setModalDraft(e.target.value)}
              autoFocus
              spellCheck={false}
            />
          )}

          {modalError && <div className="modal-error">{modalError}</div>}

          <div className="modal-footer">
            <button type="button" className="btn-secondary btn-sm" onClick={onClose}>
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
      ) : inspected.value instanceof Uint8Array ? (
        <div className="modal-form">
          {blobImageUrl && (
            <div className="blob-image-preview">
              <img src={blobImageUrl} alt={`${inspected.column} preview`} />
            </div>
          )}
          <pre className="cell-modal-body">{readOnlyDisplay}</pre>
          <div className="modal-footer">
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() =>
                downloadBinaryBytes(
                  inspected.value as Uint8Array,
                  `${inspected.column}_row${inspected.displayRowNumber}.bin`
                )
              }
            >
              <Download size={14} />
              Download BLOB
            </button>
          </div>
        </div>
      ) : (
        <pre className="cell-modal-body">{readOnlyDisplay}</pre>
      )}
    </Modal>
  );
}
