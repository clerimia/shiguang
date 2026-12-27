import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../lib/utils";
import { mediaUrl } from "../lib/api";

const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i;

const safeImageComponents: Components = {
  img: ({ src, alt }) => {
    if (typeof src === "string" && SAFE_DATA_IMAGE.test(src)) {
      return <img src={src} alt={alt ?? ""} referrerPolicy="no-referrer" />;
    }
    return <span>{`[图片: ${alt ?? ""}]`}</span>;
  },
};

export const Markdown = ({
  content,
  className,
  allowRemoteImages = true,
}: {
  content: string;
  className?: string;
  allowRemoteImages?: boolean;
}) => (
  <div className={cn("prose-shiguang", className)}>
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={
        allowRemoteImages
          ? defaultUrlTransform
          : (url, key, node) =>
              key === "src" && node.tagName === "img" ? url : defaultUrlTransform(url)
      }
      components={{
        ...(allowRemoteImages ? {} : safeImageComponents),
        a: ({ children, href }) => (
          <a href={mediaUrl(href)} target="_blank" rel="noreferrer noopener">
            {children}
          </a>
        ),
      }}
    >
      {content}
    </ReactMarkdown>
  </div>
);
