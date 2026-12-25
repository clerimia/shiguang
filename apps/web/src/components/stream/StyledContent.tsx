const INLINE_TAG_SPLIT =
  /((?:^|[\s\u3000(（[【,，。!！?？;；:：])#[^\s#\u3000,，。!！?？;；:：()（）[\]【】]{1,40})/g;

export function StyledContent({ text }: { text: string }) {
  const parts = text.split(INLINE_TAG_SPLIT);
  return (
    <>
      {parts.map((part, idx) => {
        const hashIndex = part.indexOf("#");
        if (hashIndex >= 0 && part.length > hashIndex + 1) {
          const prefix = part.slice(0, hashIndex);
          const tag = part.slice(hashIndex);
          return (
            <span key={idx}>
              {prefix}
              <span className="text-brand">{tag}</span>
            </span>
          );
        }
        return <span key={idx}>{part}</span>;
      })}
    </>
  );
}
