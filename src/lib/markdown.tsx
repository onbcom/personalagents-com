/**
 * Markdown renderer.
 *
 * Markdown is parsed to an mdast tree with unified/remark and rendered directly to
 * React elements. Deliberately no HTML string is produced and
 * `dangerouslySetInnerHTML` is never used, so authored content cannot inject markup
 * or script into a page. Raw HTML embedded in a markdown source is dropped, not
 * rendered.
 *
 * The node subset below is exactly what the article content uses; anything else is
 * ignored rather than rendered incorrectly.
 */
import type { ReactNode } from 'react'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

type MdNode = {
  type: string
  value?: string
  depth?: number
  ordered?: boolean
  checked?: boolean | null
  url?: string
  alt?: string | null
  title?: string | null
  lang?: string | null
  align?: (string | null)[]
  children?: MdNode[]
}

const processor = unified().use(remarkParse).use(remarkGfm)

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
}

function plainText(node: MdNode): string {
  if (typeof node.value === 'string') return node.value
  return (node.children ?? []).map(plainText).join('')
}

function isExternal(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

function renderChildren(node: MdNode, keyPrefix: string): ReactNode[] {
  return (node.children ?? []).map((child, index) =>
    renderNode(child, `${keyPrefix}-${index}`),
  )
}

function renderNode(node: MdNode, key: string): ReactNode {
  switch (node.type) {
    case 'text':
      return node.value ?? null

    case 'paragraph':
      return <p key={key}>{renderChildren(node, key)}</p>

    case 'heading': {
      const depth = Math.min(Math.max(node.depth ?? 2, 2), 4)
      const Tag = `h${depth}` as 'h2' | 'h3' | 'h4'
      return (
        <Tag key={key} id={slugify(plainText(node))}>
          {renderChildren(node, key)}
        </Tag>
      )
    }

    case 'strong':
      return <strong key={key}>{renderChildren(node, key)}</strong>

    case 'emphasis':
      return <em key={key}>{renderChildren(node, key)}</em>

    case 'delete':
      return <del key={key}>{renderChildren(node, key)}</del>

    case 'inlineCode':
      return <code key={key}>{node.value}</code>

    case 'code':
      // A code block scrolls horizontally when a line overflows, and a
      // scrollable box that cannot take focus is a region a keyboard user
      // simply cannot read the right-hand side of. tabIndex makes it
      // reachable; the group role and label mean a screen reader announces
      // what was just focused rather than an anonymous stop.
      return (
        <pre key={key} tabIndex={0} role="group" aria-label="Code sample">
          <code>{node.value}</code>
        </pre>
      )

    case 'blockquote':
      return <blockquote key={key}>{renderChildren(node, key)}</blockquote>

    case 'thematicBreak':
      return <hr key={key} />

    case 'break':
      return <br key={key} />

    case 'list':
      return node.ordered ? (
        <ol key={key}>{renderChildren(node, key)}</ol>
      ) : (
        <ul key={key}>{renderChildren(node, key)}</ul>
      )

    case 'listItem':
      return <li key={key}>{renderChildren(node, key)}</li>

    case 'link': {
      const url = node.url ?? '#'
      const external = isExternal(url)
      return (
        <a
          key={key}
          href={url}
          {...(external
            ? { rel: 'nofollow noopener noreferrer', target: '_blank' }
            : {})}
        >
          {renderChildren(node, key)}
        </a>
      )
    }

    case 'table': {
      const [head, ...body] = node.children ?? []
      return (
        <div className="table-scroll" key={key}>
          <table>
            {head ? (
              <thead>
                <tr>
                  {(head.children ?? []).map((cell, i) => (
                    <th key={`${key}-th-${i}`}>
                      {renderChildren(cell, `${key}-th-${i}`)}
                    </th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {body.map((row, r) => (
                <tr key={`${key}-tr-${r}`}>
                  {(row.children ?? []).map((cell, c) => (
                    <td key={`${key}-td-${r}-${c}`}>
                      {renderChildren(cell, `${key}-td-${r}-${c}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }

    // Images, raw HTML, and anything else are intentionally not rendered.
    default:
      return null
  }
}

/** Parses markdown and returns it as React nodes. */
export function renderMarkdown(source: string): ReactNode {
  const tree = processor.parse(source) as unknown as MdNode
  return renderChildren(tree, 'md')
}

export type TocEntry = { id: string; text: string; depth: number }

/** Extracts h2/h3 headings for an on-page table of contents. */
export function extractHeadings(source: string): TocEntry[] {
  const tree = processor.parse(source) as unknown as MdNode
  const entries: TocEntry[] = []

  for (const node of tree.children ?? []) {
    if (node.type !== 'heading') continue
    const depth = node.depth ?? 2
    if (depth !== 2 && depth !== 3) continue
    const text = plainText(node)
    entries.push({ id: slugify(text), text, depth })
  }

  return entries
}
