import { useI18n } from '@/i18n';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Table } from '@/components/ui/table';

// Local evidence is untrusted text. No raw HTML, remote assets, or active links.
export default function Markdown({ text }: { text: string }) {
  const { t } = useI18n();
  return <div className="markdown"><ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
    input: ({ checked }) => <span role="img" aria-label={checked ? t('complete') : t('incomplete')}>{checked ? '☑' : '☐'}</span>,
    pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
    img: ({ alt }) => <span>{alt}</span>,
    a: ({ children }) => <span>{children}</span>,
    table: ({ children }) => <Table>{children}</Table>,
    h1: ({ children }) => <h3>{children}</h3>,
    h2: ({ children }) => <h3>{children}</h3>,
    h3: ({ children }) => <h4>{children}</h4>,
  }}>{text}</ReactMarkdown></div>;
}
