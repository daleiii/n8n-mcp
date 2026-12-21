import path from 'path';
import * as fs from 'fs';
import { Module } from 'module';

export interface LoadedNode {
  packageName: string;
  nodeName: string;
  NodeClass: any;
  sourceType: 'official' | 'community' | 'custom';
  sourcePath?: string;
}

export interface CustomNodeSource {
  name: string;
  path: string;
}

/**
 * Constructible/callable stand-in for a module that cannot be resolved.
 * Any property access returns the stub itself so top-level destructuring,
 * subclassing and instantiation in node description files don't throw at
 * index time — the real dependency is only needed when the node executes.
 */
function createMissingDependencyStub(): any {
  const stub: any = new Proxy(class MissingOptionalDependency {}, {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop);
      if (typeof prop === 'symbol') return undefined;
      return stub;
    },
    apply() {
      return stub;
    },
    construct() {
      return {};
    }
  });
  return stub;
}

export class N8nNodeLoader {
  private readonly CORE_PACKAGES = [
    { name: 'n8n-nodes-base', path: 'n8n-nodes-base' },
    { name: '@n8n/n8n-nodes-langchain', path: '@n8n/n8n-nodes-langchain' }
  ];

  async loadAllNodes(): Promise<LoadedNode[]> {
    const results: LoadedNode[] = [];
    
    for (const pkg of this.CORE_PACKAGES) {
      try {
        console.log(`\n📦 Loading package: ${pkg.name} from ${pkg.path}`);
        // Use the path property to locate the package
        const packageJson = require(`${pkg.path}/package.json`);
        console.log(`  Found ${Object.keys(packageJson.n8n?.nodes || {}).length} nodes in package.json`);
        const nodes = await this.loadPackageNodes(pkg.name, pkg.path, packageJson);
        // Mark all nodes from core packages as 'official'
        for (const node of nodes) {
          node.sourceType = 'official';
        }
        results.push(...nodes);
      } catch (error) {
        console.error(`Failed to load ${pkg.name}:`, error);
      }
    }
    
    return results;
  }

  /**
   * Resolve the absolute directory of an installed package.
   * Uses require.resolve on package.json (always exported) and strips the filename.
   */
  private resolvePackageDir(packagePath: string): string {
    const pkgJsonPath = require.resolve(`${packagePath}/package.json`);
    return path.dirname(pkgJsonPath);
  }

  /**
   * Load a node module by absolute file path, bypassing package.json "exports".
   * Some packages (e.g. @n8n/n8n-nodes-langchain >=2.9) restrict exports but
   * still list node files in the n8n.nodes array — we need direct filesystem access.
   *
   * If the module fails with MODULE_NOT_FOUND — typically an optional peer
   * dependency the node only needs at execution time (e.g.
   * EmbeddingsHuggingFaceInference requiring @huggingface/inference) — retry
   * with the unresolvable dependencies stubbed so the node description can
   * still be extracted and indexed instead of silently dropping the node.
   */
  private loadNodeModule(absolutePath: string): any {
    try {
      return require(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') {
        throw error;
      }
      return this.loadNodeModuleWithStubbedDependencies(absolutePath);
    }
  }

  private loadNodeModuleWithStubbedDependencies(absolutePath: string): any {
    const moduleInternals = Module as any;
    const originalLoad = moduleInternals._load;
    const stubbedDependencies = new Set<string>();

    moduleInternals._load = function (request: string, parent: any, isMain: boolean) {
      try {
        return originalLoad.call(this, request, parent, isMain);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        // Only stub BARE specifiers (optional peer deps). A missing relative
        // ('./x') or absolute sibling is a real packaging bug that must fail
        // loudly, never the node entry file, and never errors unrelated to
        // module resolution.
        if (
          err.code === 'MODULE_NOT_FOUND' &&
          request !== absolutePath &&
          !request.startsWith('.') &&
          !path.isAbsolute(request) &&
          typeof err.message === 'string' &&
          err.message.includes(`'${request}'`)
        ) {
          stubbedDependencies.add(request);
          return createMissingDependencyStub();
        }
        throw error;
      }
    };

    try {
      const nodeModule = require(absolutePath);
      console.warn(
        `  ⚠ Loaded ${path.basename(absolutePath)} with stubbed missing dependencies: ${[...stubbedDependencies].join(', ')}`
      );
      return nodeModule;
    } finally {
      moduleInternals._load = originalLoad;
    }
  }

  /**
   * Resolve the node class from a module's exports: default export, then the
   * export matching the node name, then the first function-typed export. The
   * last step must skip non-function exports — EvaluationTrigger.node.ee.js
   * exports the constant DEFAULT_STARTING_ROW before the class, and picking
   * it silently dropped the node from the database (#937).
   */
  private resolveNodeClass(nodeModule: any, nodeName: string): any {
    return (
      nodeModule.default ||
      nodeModule[nodeName] ||
      Object.values(nodeModule).find(exported => typeof exported === 'function')
    );
  }

  private async loadPackageNodes(packageName: string, packagePath: string, packageJson: any): Promise<LoadedNode[]> {
    const n8nConfig = packageJson.n8n || {};
    const nodes: LoadedNode[] = [];
    const packageDir = this.resolvePackageDir(packagePath);

    // Check if nodes is an array or object
    const nodesList = n8nConfig.nodes || [];

    if (Array.isArray(nodesList)) {
      // Handle array format (n8n-nodes-base uses this)
      for (const nodePath of nodesList) {
        try {
          // Resolve absolute path directly to bypass package exports restrictions
          const fullPath = path.join(packageDir, nodePath);
          const nodeModule = this.loadNodeModule(fullPath);

          // Extract node name from path, including enterprise ".node.ee.js"
          // files (e.g. "dist/nodes/Evaluation/EvaluationTrigger/EvaluationTrigger.node.ee.js" -> "EvaluationTrigger")
          const nodeNameMatch = nodePath.match(/\/([^\/]+)\.node(?:\.ee)?\.(js|ts)$/);
          const nodeName = nodeNameMatch
            ? nodeNameMatch[1]
            : path.basename(nodePath).replace(/\.node(?:\.ee)?\.(js|ts)$/, '');

          const NodeClass = this.resolveNodeClass(nodeModule, nodeName);
          if (NodeClass) {
            nodes.push({ packageName, nodeName, NodeClass, sourceType: 'official' });
            console.log(`  ✓ Loaded ${nodeName} from ${packageName}`);
          } else {
            console.warn(`  ⚠ No valid export found for ${nodeName} in ${packageName}`);
          }
        } catch (error) {
          console.error(`  ✗ Failed to load node from ${packageName}/${nodePath}:`, (error as Error).message);
        }
      }
    } else {
      // Handle object format (for other packages)
      for (const [nodeName, nodePath] of Object.entries(nodesList)) {
        try {
          const fullPath = path.join(packageDir, nodePath as string);
          const nodeModule = this.loadNodeModule(fullPath);

          const NodeClass = this.resolveNodeClass(nodeModule, nodeName);
          if (NodeClass) {
            nodes.push({ packageName, nodeName, NodeClass, sourceType: 'official' });
            console.log(`  ✓ Loaded ${nodeName} from ${packageName}`);
          } else {
            console.warn(`  ⚠ No valid export found for ${nodeName} in ${packageName}`);
          }
        } catch (error) {
          console.error(`  ✗ Failed to load node ${nodeName} from ${packageName}:`, (error as Error).message);
        }
      }
    }

    return nodes;
  }

  // ========================================
  // Custom Node Loading Methods
  // ========================================

  /**
   * Load custom nodes from filesystem paths
   * Supports individual package directories or parent directories with wildcards
   */
  async loadCustomNodes(paths: string[]): Promise<LoadedNode[]> {
    const results: LoadedNode[] = [];
    const resolvedSources = this.resolveCustomPaths(paths);

    console.log(`\n📦 Loading custom nodes from ${resolvedSources.length} packages...`);

    for (const source of resolvedSources) {
      try {
        const nodes = await this.loadCustomPackage(source.path);
        for (const node of nodes) {
          node.sourcePath = source.path;
        }
        results.push(...nodes);
      } catch (error) {
        console.error(`  ✗ Failed to load custom package ${source.name}:`, (error as Error).message);
      }
    }

    return results;
  }

  /**
   * Resolve custom paths, handling wildcards and validating existence
   */
  private resolveCustomPaths(paths: string[]): CustomNodeSource[] {
    const sources: CustomNodeSource[] = [];

    for (const inputPath of paths) {
      const trimmedPath = inputPath.trim();
      if (!trimmedPath) continue;

      if (trimmedPath.endsWith('/*')) {
        // Wildcard: scan parent directory for packages
        const parentDir = trimmedPath.slice(0, -2);

        if (!fs.existsSync(parentDir)) {
          console.warn(`  ⚠ Parent directory does not exist: ${parentDir}`);
          continue;
        }

        try {
          const entries = fs.readdirSync(parentDir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const fullPath = path.join(parentDir, entry.name);
              const packageJsonPath = path.join(fullPath, 'package.json');

              if (fs.existsSync(packageJsonPath)) {
                sources.push({ name: entry.name, path: fullPath });
              } else {
                console.warn(`  ⚠ Skipping ${entry.name}: no package.json found`);
              }
            }
          }
        } catch (error) {
          console.error(`  ✗ Failed to scan directory ${parentDir}:`, (error as Error).message);
        }
      } else {
        // Direct path to a package
        if (!fs.existsSync(trimmedPath)) {
          console.warn(`  ⚠ Path does not exist: ${trimmedPath}`);
          continue;
        }

        const packageJsonPath = path.join(trimmedPath, 'package.json');
        if (!fs.existsSync(packageJsonPath)) {
          console.warn(`  ⚠ No package.json found in: ${trimmedPath}`);
          continue;
        }

        const name = path.basename(trimmedPath);
        sources.push({ name, path: trimmedPath });
      }
    }

    return sources;
  }

  /**
   * Load a single custom package from an absolute path
   */
  private async loadCustomPackage(packagePath: string): Promise<LoadedNode[]> {
    const nodes: LoadedNode[] = [];

    // Clear require cache for this package to support hot-reload
    this.clearRequireCache(packagePath);

    // Read package.json
    const packageJsonPath = path.join(packagePath, 'package.json');
    const packageJsonContent = fs.readFileSync(packageJsonPath, 'utf8');
    const packageJson = JSON.parse(packageJsonContent);

    const packageName = packageJson.name || path.basename(packagePath);
    const n8nConfig = packageJson.n8n || {};

    if (!n8nConfig.nodes || !Array.isArray(n8nConfig.nodes) || n8nConfig.nodes.length === 0) {
      console.warn(`  ⚠ No n8n.nodes array found in ${packageName}/package.json`);
      return nodes;
    }

    console.log(`  📦 Loading custom package: ${packageName}`);

    for (const nodePath of n8nConfig.nodes) {
      try {
        // Use absolute path instead of require.resolve
        const fullPath = path.resolve(packagePath, nodePath);

        if (!fs.existsSync(fullPath)) {
          console.warn(`    ⚠ Node file not found: ${fullPath}`);
          continue;
        }

        // Clear cache for this specific file
        delete require.cache[fullPath];

        const nodeModule = require(fullPath);

        // Extract node name from path
        const nodeNameMatch = nodePath.match(/\/([^\/]+)\.node\.(js|ts)$/);
        const nodeName = nodeNameMatch ? nodeNameMatch[1] : path.basename(nodePath, '.node.js');

        // Handle default export and various export patterns
        const NodeClass = nodeModule.default || nodeModule[nodeName] || Object.values(nodeModule)[0];

        if (NodeClass) {
          nodes.push({
            packageName,
            nodeName,
            NodeClass,
            sourceType: 'custom',
            sourcePath: packagePath
          });
          console.log(`    ✓ Loaded custom node: ${nodeName}`);
        } else {
          console.warn(`    ⚠ No valid export found for ${nodeName} in ${packageName}`);
        }
      } catch (error) {
        console.error(`    ✗ Failed to load custom node from ${nodePath}:`, (error as Error).message);
      }
    }

    return nodes;
  }

  /**
   * Clear require cache for all files in a directory (for hot-reload support)
   */
  clearRequireCache(packagePath: string): void {
    const keysToRemove = Object.keys(require.cache).filter(key =>
      key.startsWith(packagePath)
    );
    for (const key of keysToRemove) {
      delete require.cache[key];
    }
  }
}