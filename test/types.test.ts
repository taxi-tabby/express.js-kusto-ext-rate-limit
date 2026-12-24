import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(__dirname, '..');

/** Type-checks a file of `test/types` with the settings that matter in a framework project. */
function problemsIn(file: string): string[] {
    const options: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        esModuleInterop: true,
        target: ts.ScriptTarget.ES2021,
        module: ts.ModuleKind.CommonJS,
        moduleResolution: ts.ModuleResolutionKind.Node10,
        types: ['node'],
        paths: { '@lib/*': [path.join(__dirname, 'types/lib/*')] },
    };
    const host = ts.createCompilerHost(options);
    // `augment.d.ts` refers to the build output, which need not exist or be up to date here.
    host.resolveModuleNameLiterals = (names, containingFile) =>
        names.map(({ text }) =>
            text === './dist' && path.basename(containingFile) === 'augment.d.ts'
                ? ts.resolveModuleName('./src/index', containingFile, options, host)
                : ts.resolveModuleName(text, containingFile, options, host),
        );
    const program = ts.createProgram([path.join(__dirname, 'types', file)], options, host);
    return ts.getPreEmitDiagnostics(program).map(({ file, start, messageText }) => {
        const line = file && start !== undefined ? file.getLineAndCharacterOfPosition(start).line + 1 : 0;
        const where = file ? path.relative(root, file.fileName) : '';
        return `${where}:${line} ${ts.flattenDiagnosticMessageText(messageText, ' ')}`;
    });
}

// The compiler has a lot to read, and other programs may need the computer as well.
jest.setTimeout(120_000);

describe('types', () => {
    it("augment.d.ts adds RATE_LIMIT to the framework's router and keeps everything else", () => {
        expect(problemsIn('route.ts')).toEqual([]);
    });

    it('accept the clients of ioredis and redis', () => {
        expect(problemsIn('stores.ts')).toEqual([]);
    });
});
