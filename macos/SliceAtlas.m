#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <WebKit/WebKit.h>

typedef void (^ExportReply)(id result, NSString *errorMessage);

@interface SliceAtlas : NSObject <NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandlerWithReply>
@property (nonatomic) NSWindow *window;
@property (nonatomic) WKWebView *webView;
@property (nonatomic) NSTask *engine;
@property (nonatomic) NSPipe *engineInput;
@property (nonatomic) NSPipe *engineOutput;
@property (nonatomic) NSMutableData *startupOutput;
@property (nonatomic) NSURL *workbenchURL;
@property (nonatomic) NSString *exportToken;
@property (nonatomic) NSFileHandle *exportFile;
@property (nonatomic) NSURL *exportStaging;
@property (nonatomic) NSURL *exportDestination;
@end

@implementation SliceAtlas

- (void)installMenus {
    NSMenu *bar = [NSMenu new];
    NSMenuItem *app = [bar addItemWithTitle:@"Slice Atlas" action:nil keyEquivalent:@""];
    app.submenu = [[NSMenu alloc] initWithTitle:app.title];
    [app.submenu addItemWithTitle:@"关于 Slice Atlas" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [app.submenu addItem:NSMenuItem.separatorItem];
    [app.submenu addItemWithTitle:@"退出 Slice Atlas" action:@selector(terminate:) keyEquivalent:@"q"];

    NSMenuItem *file = [bar addItemWithTitle:@"文件" action:nil keyEquivalent:@""];
    file.submenu = [[NSMenu alloc] initWithTitle:file.title];
    [file.submenu addItemWithTitle:@"关闭窗口" action:@selector(performClose:) keyEquivalent:@"w"];

    NSMenuItem *edit = [bar addItemWithTitle:@"编辑" action:nil keyEquivalent:@""];
    edit.submenu = [[NSMenu alloc] initWithTitle:edit.title];
    [edit.submenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [edit.submenu addItem:NSMenuItem.separatorItem];
    [edit.submenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit.submenu addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [edit.submenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit.submenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];

    NSMenuItem *view = [bar addItemWithTitle:@"显示" action:nil keyEquivalent:@""];
    view.submenu = [[NSMenu alloc] initWithTitle:view.title];
    NSMenuItem *fullscreen = [view.submenu addItemWithTitle:@"切换全屏" action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fullscreen.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
    NSApp.mainMenu = bar;
}

- (void)showStatus:(NSString *)message loading:(BOOL)loading {
    NSView *view = [NSView new];
    NSTextField *label = [NSTextField wrappingLabelWithString:message];
    label.font = [NSFont systemFontOfSize:15 weight:NSFontWeightMedium];
    label.alignment = NSTextAlignmentCenter;
    NSStackView *stack = [NSStackView stackViewWithViews:@[label]];
    stack.orientation = NSUserInterfaceLayoutOrientationVertical;
    stack.alignment = NSLayoutAttributeCenterX;
    stack.spacing = 14;
    if (loading) {
        NSProgressIndicator *spinner = [NSProgressIndicator new];
        spinner.style = NSProgressIndicatorStyleSpinning;
        [spinner startAnimation:nil];
        [stack insertArrangedSubview:spinner atIndex:0];
    }
    stack.translatesAutoresizingMaskIntoConstraints = NO;
    [view addSubview:stack];
    [NSLayoutConstraint activateConstraints:@[
        [stack.centerXAnchor constraintEqualToAnchor:view.centerXAnchor],
        [stack.centerYAnchor constraintEqualToAnchor:view.centerYAnchor],
        [stack.leadingAnchor constraintGreaterThanOrEqualToAnchor:view.leadingAnchor constant:24],
        [stack.trailingAnchor constraintLessThanOrEqualToAnchor:view.trailingAnchor constant:-24],
        [stack.widthAnchor constraintLessThanOrEqualToConstant:540]
    ]];
    self.window.contentView = view;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [self installMenus];
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1280, 850)
                                            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                                                      NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
                                              backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Slice Atlas";
    self.window.releasedWhenClosed = NO;
    self.window.contentMinSize = NSMakeSize(600, 420);
    self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    [self.window center];
    [self.window setFrameAutosaveName:@"Slice Atlas Workbench"];
    [self showStatus:@"正在加载 A1.fbx…" loading:YES];
    [self.window makeKeyAndOrderFront:nil];
    [self startEngine];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    [self.engineInput.fileHandleForWriting closeFile];
    self.engineOutput.fileHandleForReading.readabilityHandler = nil;
    [self.webView.configuration.userContentController removeScriptMessageHandlerForName:@"saveExport"
        contentWorld:WKContentWorld.pageWorld];
    [self clearExport];
}

- (void)startEngine {
#if defined(__arm64__)
    NSString *runtime = @"runtime-arm64";
#else
    NSString *runtime = @"runtime-x86_64";
#endif
    NSURL *resources = NSBundle.mainBundle.resourceURL;
    NSString *python = [runtime stringByAppendingPathComponent:@"bin/python3.12"];
    self.engineInput = [NSPipe pipe];
    self.engineOutput = [NSPipe pipe];
    self.startupOutput = [NSMutableData data];
    self.engine = [NSTask new];
    self.engine.executableURL = [resources URLByAppendingPathComponent:python];
    self.engine.arguments = @[@"-E", @"-s", @"-B", [resources URLByAppendingPathComponent:@"app.py"].path,
                              @"--desktop", @"--port", @"18765"];
    self.engine.currentDirectoryURL = resources;
    self.engine.standardInput = self.engineInput;
    self.engine.standardOutput = self.engineOutput;
    self.engine.standardError = self.engineOutput;
    __weak SliceAtlas *owner = self;
    self.engineOutput.fileHandleForReading.readabilityHandler = ^(NSFileHandle *handle) {
        NSData *data = handle.availableData;
        if (data.length == 0) {
            handle.readabilityHandler = nil;
            return;
        }
        dispatch_async(dispatch_get_main_queue(), ^{ [owner receiveEngineOutput:data]; });
    };
    self.engine.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [owner showStatus:@"本地切片服务已停止。请重新打开 Slice Atlas。" loading:NO];
        });
    };
    NSError *error = nil;
    if (![self.engine launchAndReturnError:&error]) {
        self.engineOutput.fileHandleForReading.readabilityHandler = nil;
        [self showStatus:[NSString stringWithFormat:@"无法启动 Slice Atlas。\n%@", error.localizedDescription] loading:NO];
    }
}

- (void)receiveEngineOutput:(NSData *)data {
    if (self.workbenchURL) return;
    [self.startupOutput appendData:data];
    NSString *output = [[NSString alloc] initWithData:self.startupOutput encoding:NSUTF8StringEncoding];
    for (NSString *line in [output componentsSeparatedByString:@"\n"]) {
        if (![line hasPrefix:@"http://127.0.0.1:"] || ![line hasSuffix:@"/"]) continue;
        NSURL *url = [NSURL URLWithString:line];
        if (![url.host isEqualToString:@"127.0.0.1"] || url.port.integerValue <= 0 ||
            ![url.path isEqualToString:@"/"] || url.query || url.fragment || url.user) continue;
        self.workbenchURL = url;
        self.startupOutput = nil;
        WKWebViewConfiguration *configuration = [WKWebViewConfiguration new];
        configuration.preferences.elementFullscreenEnabled = YES;
        [configuration.userContentController addScriptMessageHandlerWithReply:self
            contentWorld:WKContentWorld.pageWorld name:@"saveExport"];
        self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:configuration];
        self.webView.navigationDelegate = self;
        self.webView.UIDelegate = self;
        self.window.contentView = self.webView;
        [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
        return;
    }
    if (self.startupOutput.length > 8192) [self.startupOutput setLength:0];
}

- (BOOL)isWorkbenchURL:(NSURL *)url {
    return [url.scheme isEqualToString:@"http"] && [url.host isEqualToString:@"127.0.0.1"] &&
        [url.port isEqual:self.workbenchURL.port];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation
    withError:(NSError *)error {
    if (error.code == NSURLErrorCancelled) return;
    [self showStatus:[NSString stringWithFormat:@"无法打开本地工作台。\n%@", error.localizedDescription] loading:NO];
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    if (self.exportFile) [self clearExport];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [self clearExport];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    decisionHandler([self isWorkbenchURL:action.request.URL]
        ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
    initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))completion {
    if (!frame.mainFrame || ![self isWorkbenchURL:frame.request.URL]) {
        completion(nil);
        return;
    }
    [webView evaluateJavaScript:@"Boolean(document.getElementById('texture-dialog')?.open)"
        completionHandler:^(id editingTexture, NSError *error) {
            BOOL texture = !error && [editingTexture boolValue];
            NSOpenPanel *panel = [NSOpenPanel openPanel];
            panel.title = texture ? @"添加贴图" : @"导入 3D 模型";
            panel.canChooseDirectories = NO;
            panel.allowsMultipleSelection = NO;
            panel.allowedContentTypes = texture ? @[UTTypePNG, UTTypeJPEG]
                : @[[UTType typeWithFilenameExtension:@"fbx"], [UTType typeWithFilenameExtension:@"obj"]];
            [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
                completion(response == NSModalResponseOK ? panel.URLs : nil);
            }];
        }];
}

- (void)beginExportNamed:(NSString *)filename reply:(ExportReply)reply {
    if (self.exportToken) {
        reply(nil, @"请先完成当前文件的保存。");
        return;
    }
    if (![filename isKindOfClass:NSString.class] || !filename.length ||
        ![filename isEqualToString:filename.lastPathComponent]) {
        reply(nil, @"导出文件名无效。");
        return;
    }
    NSString *token = NSUUID.UUID.UUIDString;
    self.exportToken = token;
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.title = @"保存导出文件";
    panel.nameFieldStringValue = filename;
    panel.canCreateDirectories = YES;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        if (![self.exportToken isEqualToString:token]) {
            reply(nil, @"保存会话已结束。");
            return;
        }
        NSURL *destination = result == NSModalResponseOK ? panel.URL : nil;
        if (!destination) {
            [self clearExport];
            reply(NSNull.null, nil);
            return;
        }
        NSString *name = [NSString stringWithFormat:@".slice-atlas-%@.tmp", token];
        NSURL *staging = [destination.URLByDeletingLastPathComponent URLByAppendingPathComponent:name];
        NSError *error = nil;
        if ([[NSData data] writeToURL:staging options:NSDataWritingWithoutOverwriting error:&error]) {
            self.exportStaging = staging;
            self.exportFile = [NSFileHandle fileHandleForWritingToURL:staging error:&error];
        }
        if (!self.exportFile) {
            [self clearExport];
            reply(nil, error.localizedDescription ?: @"无法创建导出文件。");
            return;
        }
        self.exportDestination = destination;
        reply(token, nil);
    }];
}

- (void)clearExport {
    [self.exportFile closeAndReturnError:nil];
    self.exportFile = nil;
    if (self.exportStaging) [NSFileManager.defaultManager removeItemAtURL:self.exportStaging error:nil];
    self.exportStaging = nil;
    self.exportDestination = nil;
    self.exportToken = nil;
}

- (void)finishExport:(ExportReply)reply {
    NSError *error = nil;
    BOOL closed = [self.exportFile closeAndReturnError:&error];
    self.exportFile = nil;
    NSFileManager *files = NSFileManager.defaultManager;
    BOOL saved = NO;
    if (closed) {
        NSURL *destination = self.exportDestination;
        NSURL *staging = self.exportStaging;
        saved = [files fileExistsAtPath:destination.path]
            ? [files replaceItemAtURL:destination withItemAtURL:staging backupItemName:nil
                               options:0 resultingItemURL:nil error:&error]
            : [files moveItemAtURL:staging toURL:destination error:&error];
    }
    [self clearExport];
    if (saved) reply(@YES, nil);
    else reply(nil, error.localizedDescription ?: @"无法保存导出文件。");
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
    replyHandler:(ExportReply)reply {
    if (message.webView != self.webView || !message.frameInfo.mainFrame ||
        ![self isWorkbenchURL:message.frameInfo.request.URL] || ![message.body isKindOfClass:NSDictionary.class]) {
        reply(nil, @"导出请求无效。");
        return;
    }
    NSDictionary *body = message.body;
    id action = body[@"action"];
    if ([action isEqual:@"begin"]) {
        [self beginExportNamed:body[@"filename"] reply:reply];
    } else if (!self.exportFile || ![self.exportToken isEqual:body[@"token"]]) {
        reply(nil, @"保存会话已结束。");
    } else if ([action isEqual:@"append"]) {
        NSString *encoded = body[@"data"];
        // Keep the decoder bounded to one 512 KiB chunk sent by the workbench.
        NSData *data = [encoded isKindOfClass:NSString.class] && encoded.length <= 4 * ((512 * 1024 + 2) / 3)
            ? [[NSData alloc] initWithBase64EncodedString:encoded options:0] : nil;
        NSError *error = nil;
        if (data.length && [self.exportFile writeData:data error:&error]) {
            reply(@YES, nil);
        } else {
            [self clearExport];
            reply(nil, error.localizedDescription ?: @"无法写入导出文件。");
        }
    } else if ([action isEqual:@"finish"]) {
        [self finishExport:reply];
    } else if ([action isEqual:@"cancel"]) {
        [self clearExport];
        reply(@YES, nil);
    } else {
        reply(nil, @"导出请求无效。");
    }
}

@end

int main(void) {
    @autoreleasepool {
        NSApplication *application = NSApplication.sharedApplication;
        [application setActivationPolicy:NSApplicationActivationPolicyRegular];
        __attribute__((objc_precise_lifetime)) SliceAtlas *delegate = [SliceAtlas new];
        application.delegate = delegate;
        [application run];
    }
    return 0;
}
