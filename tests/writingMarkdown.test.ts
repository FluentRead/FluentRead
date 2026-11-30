import {describe, expect, it} from 'vitest';

// 纯 Markdown 转换直接使用真实解析器，不依赖浏览器、模型客户端或 Vue 卡片隔离。
import {writingPlainText} from '@/src/features/writing-assistant/markdown';

describe('Writing Markdown to Gmail plain text', () => {
    it('removes headings and emphasis while preserving paragraphs, soft breaks and inline code', () => {
        const markdown = '# **Reply**\r\n\r\nHello *there*, _friend_ and __team__.\r\nUse `x * y` and snake_case_value.\r\n\r\n---\r\nThanks.';
        expect(writingPlainText(markdown)).toBe('Reply\n\nHello there, friend and team.\nUse x * y and snake_case_value.\n\nThanks.');
    });

    it('retains list structure, nested indentation, ordered numbering, and blockquote prefixes', () => {
        expect(writingPlainText('- **First**\n+ Second\n\n3. `check()`\n4) Done')).toBe('• First\n• Second\n\n3. check()\n4. Done');
        expect(writingPlainText('- Parent\n  - Child\n\t\t1. Step one\n\t\t2. Step two\n- Sibling\n1. Ordered')).toBe('• Parent\n  • Child\n    1. Step one\n    2. Step two\n• Sibling\n\n1. Ordered');
        expect(writingPlainText('> A **quoted** message\n> continues here.')).toBe('> A quoted message\n> continues here.');
        expect(writingPlainText('>\n> Next line')).toBe('>\n> Next line');
    });

    it('strips closed strikethrough cleanly while preserving inline code, escaped tildes, and unclosed markers', () => {
        expect(writingPlainText('Keep ~~removed~~ and ~~**bold strike**~~ and **~~strike bold~~**.')).toBe('Keep removed and bold strike and strike bold.');
        expect(writingPlainText('Literal `~~code~~` and \\~\\~escaped\\~\\~ and ~~unclosed')).toBe('Literal ~~code~~ and ~~escaped~~ and ~~unclosed');
    });

    it('keeps code literally, including Markdown, HTML, lists and resource syntax inside fences', () => {
        const code = '  const label = "**literal**";\n- not a list\n<img src="https://example.test/pixel">\n[guide](https://example.test)';
        expect(writingPlainText(`\`\`\`html\n${code}\n\`\`\``)).toBe(code);
        expect(writingPlainText('~~~\n  unfinished\n# still code')).toBe('  unfinished\n# still code');
        expect(writingPlainText('Use `[guide](https://example.test)` literally.')).toBe('Use [guide](https://example.test) literally.');
    });

    it('removes emphasis around protected code and links without colliding with original private-use text', () => {
        expect(writingPlainText('**Use `a * b` and [Guide](https://example.test/_path_)**.')).toBe('Use a * b and Guide (https://example.test/_path_).');
        expect(writingPlainText('_`snake_case`_ \\*literal\\* \uE000 **`code`**')).toBe('snake_case *literal* \uE000 code');
    });

    it('projects tables into readable rows without losing escaped pipes or partial cells', () => {
        expect(writingPlainText('| **Name** | Value |\n| :--- | ---: |\n| `a\\|b` | *one* |\n| Two |')).toBe('Name\tValue\na|b\tone\nTwo');
        expect(writingPlainText('Name | Value\n--- | ---')).toBe('Name\tValue');
    });

    it('keeps link labels and exact URLs, including nested brackets, URL underscores and balanced parentheses', () => {
        expect(writingPlainText('[[1]](https://example.test/ref) and [See [Fig 1]](https://example.test/fig) and ![Alt [v2]](https://example.test/img.png)')).toBe('[1] (https://example.test/ref) and See [Fig 1] (https://example.test/fig) and Alt [v2] (https://example.test/img.png)');
        expect(writingPlainText('[**Guide**](https://example.test/_private_/guide_(new))')).toBe('Guide (https://example.test/_private_/guide_(new))');
        expect(writingPlainText('[Guide](<https://example.test/a b> "A title") and [Help](https://example.test/help \'Help title\')')).toBe('Guide (https://example.test/a b) and Help (https://example.test/help)');
        expect(writingPlainText('[https://example.test](https://example.test) [](https://example.test/empty) [label]()')).toBe('https://example.test https://example.test/empty label');
        expect(writingPlainText('[guide](https://example.test/a\\(b\\))')).toBe('guide (https://example.test/a(b))');
    });

    it('keeps image addresses and unsafe-looking links as inert plain strings', () => {
        const markdown = '<script>alert("literal")</script>\n\n![Diagram](https://example.test/pixel) [Run](javascript:alert(1))';
        expect(writingPlainText(markdown)).toBe('<script>alert("literal")</script>\n\nDiagram (https://example.test/pixel) Run (javascript:alert(1))');
    });

    it('preserves escaped punctuation and incomplete syntax without guessing missing content', () => {
        expect(writingPlainText('\\*literal\\* \\[label\\] \\_value\\_')).toBe('*literal* [label] _value_');
        expect(writingPlainText('[a\\]b](https://example.test)')).toBe('a]b (https://example.test)');
        expect(writingPlainText('**unfinished [guide](https://example.test')).toBe('**unfinished [guide](https://example.test');
        expect(writingPlainText('')).toBe('');
        expect(writingPlainText('\n\n```\n```\n\n---\n')).toBe('');
    });
});
