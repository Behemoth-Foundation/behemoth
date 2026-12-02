/**
 * =============================================================================
 * apps/soc/PlaybookEditor.jsx — Markdown rich-text editor + viewer (Tiptap 3)
 * =============================================================================
 *   <PlaybookDoc markdown={md} />                       read-only, rendered
 *   <PlaybookEditor value={md} onChange={setMd} />      editing (admins)
 *
 * A Tiptap 3 editor with the usual Markdown typing shortcuts. It LOADS and SAVES
 * Markdown through Tiptap's official Markdown extension (@tiptap/markdown,
 * editor.getMarkdown() / contentType: 'markdown'), so a playbook is plain
 * Markdown in the database and can be copied anywhere.
 *
 * Typing shortcuts: "# " / "## " / "### " headings, "- " bullets, "1. "
 * numbered, "[ ] " checklist item (each one becomes a step on incidents),
 * "> " quote, "```" code block, "---" divider, **bold**, *italic*, `code`.
 * The toolbar does the same. "Markdown" switches to the raw text (paste a
 * runbook from anywhere) and back.
 *
 * What it can show is fixed by the extensions below (no raw HTML is ever
 * rendered); links only open http(s) / mailto, in a new tab.
 * =============================================================================
 */

import { useEffect, useRef, useState } from 'react';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableKit } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { Markdown } from '@tiptap/markdown';
import Icon from '../../components/Icon.jsx';
import p from './Playbooks.module.css';

/** The editor's abilities (= what a playbook can contain). */
function extensions({ editable, placeholder }) {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: !editable, // reading: a click opens it; editing: the toolbar does
        autolink: true,
        defaultProtocol: 'https',
        // Web and mail links only — never javascript: or data:.
        isAllowedUri: (url, ctx) => /^(https?:\/\/|mailto:)/i.test(url) || (!/^[a-z][a-z0-9+.-]*:/i.test(url) && ctx.defaultValidate(`https://${url}`)),
        HTMLAttributes: { target: '_blank', rel: 'noopener noreferrer nofollow' },
      },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ table: { resizable: false } }),
    Placeholder.configure({ placeholder: placeholder || '' }),
    Markdown,
  ];
}

/** Read-only rendering of a playbook's Markdown. */
export function PlaybookDoc({ markdown }) {
  const editor = useEditor({
    editable: false,
    extensions: extensions({ editable: false }),
    content: markdown || '',
    contentType: 'markdown',
  });
  // New Markdown (another playbook / a newer version) → show it.
  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.getMarkdown() !== (markdown || '')) editor.commands.setContent(markdown || '', { contentType: 'markdown' });
  }, [editor, markdown]);
  return <EditorContent editor={editor} className={p.doc} />;
}

const BLOCKS = [
  ['p', 'Text'],
  ['h1', 'Title'],
  ['h2', 'Heading'],
  ['h3', 'Subheading'],
];

/** Formatting buttons (onMouseDown preventDefault keeps the selection). */
function Toolbar({ editor, source, onSource }) {
  const st = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      block: e.isActive('heading', { level: 1 }) ? 'h1' : e.isActive('heading', { level: 2 }) ? 'h2' : e.isActive('heading', { level: 3 }) ? 'h3' : 'p',
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      code: e.isActive('code'),
      bullet: e.isActive('bulletList'),
      ordered: e.isActive('orderedList'),
      task: e.isActive('taskList'),
      quote: e.isActive('blockquote'),
      codeBlock: e.isActive('codeBlock'),
      link: e.isActive('link'),
      table: e.isActive('table'),
      canUndo: e.can().undo(),
      canRedo: e.can().redo(),
    }),
  });
  const chain = () => editor.chain().focus();
  const btn = (label, title, on, run, disabled = false) => (
    <button type="button" className={`${p.tb} ${on ? p.tbOn : ''}`} title={title} aria-label={title} aria-pressed={on} disabled={disabled || source} onMouseDown={(e) => e.preventDefault()} onClick={run}>
      {label}
    </button>
  );
  const setLink = () => {
    const prev = editor.getAttributes('link').href || '';
    // eslint-disable-next-line no-alert
    const url = window.prompt('Link address (empty = remove the link)', prev);
    if (url === null) return;
    if (!url.trim()) chain().extendMarkRange('link').unsetLink().run();
    else chain().extendMarkRange('link').setLink({ href: url.trim() }).run();
  };
  return (
    <div className={p.toolbar} role="toolbar" aria-label="Formatting">
      {btn('↶', 'Undo', false, () => chain().undo().run(), !st.canUndo)}
      {btn('↷', 'Redo', false, () => chain().redo().run(), !st.canRedo)}
      <span className={p.tbSep} />
      <select
        className={p.tbSelect}
        value={st.block}
        disabled={source}
        aria-label="Text style"
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'p') chain().setParagraph().run();
          else chain().setHeading({ level: Number(v[1]) }).run();
        }}
      >
        {BLOCKS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      <span className={p.tbSep} />
      {btn(<b>B</b>, 'Bold (⌘B)', st.bold, () => chain().toggleBold().run())}
      {btn(<i>I</i>, 'Italic (⌘I)', st.italic, () => chain().toggleItalic().run())}
      {btn(<s>S</s>, 'Strikethrough', st.strike, () => chain().toggleStrike().run())}
      {btn(<code>{'<>'}</code>, 'Inline code', st.code, () => chain().toggleCode().run())}
      {btn(<Icon name="link" />, 'Link', st.link, setLink)}
      <span className={p.tbSep} />
      {btn('•', 'Bullet list', st.bullet, () => chain().toggleBulletList().run())}
      {btn('1.', 'Numbered list', st.ordered, () => chain().toggleOrderedList().run())}
      {btn('☑', 'Checklist — each item becomes a step on incidents', st.task, () => chain().toggleTaskList().run())}
      {btn('❝', 'Quote', st.quote, () => chain().toggleBlockquote().run())}
      {btn('{ }', 'Code block (commands, config)', st.codeBlock, () => chain().toggleCodeBlock().run())}
      {btn('―', 'Divider', false, () => chain().setHorizontalRule().run())}
      {btn('▦', st.table ? 'Delete table' : 'Table', st.table, () => (st.table ? chain().deleteTable().run() : chain().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()))}
      {st.table && (
        <>
          {btn('+row', 'Add a row below', false, () => chain().addRowAfter().run())}
          {btn('−row', 'Delete this row', false, () => chain().deleteRow().run())}
          {btn('+col', 'Add a column right', false, () => chain().addColumnAfter().run())}
          {btn('−col', 'Delete this column', false, () => chain().deleteColumn().run())}
        </>
      )}
      <span className={p.spacer} />
      <button type="button" className={`${p.tb} ${source ? p.tbOn : ''}`} aria-pressed={source} title="Edit the raw Markdown" onClick={onSource}>
        Markdown
      </button>
    </div>
  );
}

/**
 * The editor. `value` is read once at mount (and after a Markdown-source
 * edit); every change calls onChange(markdown).
 */
export default function PlaybookEditor({ value, onChange }) {
  const [source, setSource] = useState(false);
  const [raw, setRaw] = useState(value || '');
  const changed = useRef(onChange);
  changed.current = onChange;

  const editor = useEditor({
    extensions: extensions({ editable: true, placeholder: 'Write the playbook… "## " heading, "- " list, "[ ] " checklist step' }),
    content: value || '',
    contentType: 'markdown',
    onUpdate: ({ editor: e }) => changed.current(e.getMarkdown()),
  });

  const toggleSource = () => {
    if (!editor) return;
    if (source) {
      // Raw text → back into the editor (and normalised by it).
      editor.commands.setContent(raw, { contentType: 'markdown' });
      changed.current(editor.getMarkdown());
    } else {
      setRaw(editor.getMarkdown());
    }
    setSource(!source);
  };

  if (!editor) return null;
  return (
    <div className={p.editor}>
      <Toolbar editor={editor} source={source} onSource={toggleSource} />
      {source ? (
        <textarea
          className={p.source}
          value={raw}
          spellCheck={false}
          aria-label="Markdown"
          onChange={(e) => {
            setRaw(e.target.value);
            changed.current(e.target.value);
          }}
        />
      ) : (
        <EditorContent editor={editor} className={`${p.doc} ${p.editing}`} />
      )}
    </div>
  );
}
