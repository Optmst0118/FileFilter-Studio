#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <node_api.h>
#include <string>

static napi_env actionEnv;
static napi_ref actionCallback;

void emitNativeAction(NSString *action, NSString *value, NSString *input = @"") {
    if (!actionCallback) return;
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"action": action, @"value": value, @"input": input}
                                                  options:0 error:nullptr];
    napi_handle_scope scope;
    if (napi_open_handle_scope(actionEnv, &scope) != napi_ok) return;
    napi_value callback, context, argument;
    napi_get_reference_value(actionEnv, actionCallback, &callback);
    napi_get_undefined(actionEnv, &context);
    napi_create_string_utf8(actionEnv, static_cast<const char *>(data.bytes), data.length, &argument);
    napi_call_function(actionEnv, context, callback, 1, &argument, nullptr);
    napi_close_handle_scope(actionEnv, scope);
}

@interface FFSettingsSurface : NSView
@end
@implementation FFSettingsSurface
- (BOOL)isFlipped { return YES; }
@end

@interface FFSettingsNumberField : NSTextField
@end
@implementation FFSettingsNumberField
- (NSRect)focusRingMaskBounds { return NSInsetRect(self.bounds, 0, (NSHeight(self.bounds) - 32) / 2); }
- (void)drawFocusRingMask {
    [[NSBezierPath bezierPathWithRoundedRect:self.focusRingMaskBounds xRadius:16 yRadius:16] fill];
}
@end

@interface FFSettingsCard : FFSettingsSurface
@end
@implementation FFSettingsCard
- (void)updateLayer {
    self.layer.cornerRadius = 19;
    self.layer.masksToBounds = YES;
    self.layer.borderWidth = 1.0 / MAX(1.0, self.window.backingScaleFactor);
    self.layer.borderColor = NSColor.separatorColor.CGColor;
    self.layer.cornerCurve = kCACornerCurveContinuous;
    self.layer.backgroundColor = NSColor.controlBackgroundColor.CGColor;
}
- (BOOL)wantsUpdateLayer { return YES; }
@end

static NSDictionary *record(id value) {
    return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

static NSTextField *text(NSString *label, CGFloat size, NSFontWeight weight = NSFontWeightRegular) {
    NSTextField *field = [NSTextField labelWithString:label];
    field.font = [NSFont systemFontOfSize:size weight:weight];
    field.lineBreakMode = NSLineBreakByTruncatingTail;
    return field;
}

@interface FFNativeSettings : NSObject
@property FFSettingsSurface *root;
@property NSScrollView *scroll;
@property FFSettingsSurface *document;
@property FFSettingsSurface *stack;
@property NSTextField *notice;
@property NSArray *sections;
@property NSMutableDictionary<NSString *, NSControl *> *inputs;
@property NSMapTable<NSControl *, NSDictionary *> *actions;
@property NSSegmentedControl *theme;
@property NSPopover *helpPopover;
@end

@implementation FFNativeSettings
- (instancetype)init {
    if (!(self = [super init])) return nil;
    _root = [FFSettingsSurface new];
    _root.identifier = @"FileFilterSettings";
    _root.accessibilityRole = NSAccessibilityGroupRole;
    _root.accessibilityLabel = @"设置";
    _root.wantsLayer = YES;
    _root.layer.masksToBounds = YES;
    _scroll = [NSScrollView new];
    _scroll.drawsBackground = NO;
    _scroll.hasVerticalScroller = YES;
    _scroll.scrollerStyle = NSScrollerStyleOverlay;
    _scroll.autohidesScrollers = YES;
    _scroll.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    _document = [FFSettingsSurface new];
    _stack = [FFSettingsSurface new];
    _stack.accessibilityLabel = @"设置";
    [_document addSubview:_stack];
    _scroll.documentView = _document;
    [_root addSubview:_scroll];
    _notice = text(@"", 12, NSFontWeightMedium);
    _notice.wantsLayer = YES;
    [_root addSubview:_notice];
    return self;
}

- (NSView *)glassWithContent:(NSView *)content size:(NSSize)size interactive:(BOOL)interactive {
    if (@available(macOS 26.0, *)) {
        NSGlassEffectView *glass = [[NSGlassEffectView alloc] initWithFrame:NSMakeRect(0, 0, size.width, size.height)];
        glass.cornerRadius = size.height / 2;
        if (@available(macOS 27.0, *)) glass.effectIsInteractive = interactive;
        glass.contentView = content;
        return glass;
    }
    return content;
}

- (NSButton *)button:(NSDictionary *)command {
    NSString *action = command[@"action"];
    NSString *title = command[@"text"];
    NSString *symbol = [@{@"watch-add": @"folder.badge.plus", @"watch-remove": @"minus"} objectForKey:action];
    NSButton *button = [NSButton buttonWithTitle:title target:self action:@selector(perform:)];
    if (symbol) {
        button.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:command[@"title"]];
        button.imagePosition = NSImageOnly;
        button.accessibilityLabel = command[@"title"];
    }
    button.toolTip = [command[@"title"] length] ? command[@"title"] : nil;
    if (@available(macOS 26.0, *)) {
        button.bezelStyle = NSBezelStyleGlass;
        button.borderShape = symbol ? NSControlBorderShapeCircle : NSControlBorderShapeCapsule;
    } else button.bezelStyle = NSBezelStylePush;
    button.controlSize = NSControlSizeRegular;
    CGFloat width = symbol ? 36 : MAX(55, button.intrinsicContentSize.width);
    button.frame = NSMakeRect(0, 0, width, 32);
    button.identifier = action;
    [self.actions setObject:command forKey:button];
    return button;
}

- (void)perform:(NSControl *)sender {
    NSDictionary *command = [self.actions objectForKey:sender];
    if (!command) return;
    if ([sender isKindOfClass:NSSwitch.class]) {
        emitNativeAction(@"toggle", ((NSSwitch *)sender).state == NSControlStateValueOn ? @"1" : @"0", command[@"id"]);
    } else if ([sender isKindOfClass:NSSegmentedControl.class]) {
        NSInteger index = ((NSSegmentedControl *)sender).selectedSegment;
        NSArray *segments = command[@"segments"];
        if (index >= 0 && (NSUInteger)index < segments.count) emitNativeAction(@"theme", segments[index][@"value"]);
    } else if (command[@"input"]) {
        NSString *key = command[@"input"];
        NSTextField *field = (NSTextField *)self.inputs[key];
        NSString *value = field.currentEditor ? field.currentEditor.string : field.stringValue;
        emitNativeAction(command[@"action"], value, key);
    } else {
        emitNativeAction(command[@"action"], command[@"value"]);
    }
}

- (void)folderCommand:(NSMenuItem *)sender {
    emitNativeAction(sender.identifier, sender.representedObject);
}

- (NSView *)controlForRow:(NSDictionary *)row {
    NSDictionary *input = record(row[@"input"]);
    NSDictionary *command = record(row[@"button"]);
    NSArray *segments = row[@"segments"];
    NSString *identifier = input[@"id"];
    if (segments.count) {
        NSArray *labels = [segments valueForKey:@"text"];
        NSSegmentedControl *control = [NSSegmentedControl segmentedControlWithLabels:labels
            trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(perform:)];
        control.segmentStyle = NSSegmentStyleAutomatic;
        if (@available(macOS 26.0, *)) control.borderShape = NSControlBorderShapeCapsule;
        control.identifier = @"appearance";
        control.accessibilityLabel = row[@"label"];
        for (NSInteger i = 0; i < control.segmentCount; ++i) [control setWidth:48 forSegment:i];
        [control sizeToFit];
        self.theme = control;
        [self.actions setObject:@{@"segments": segments} forKey:control];
        return control;
    }
    if ([input[@"type"] isEqual:@"checkbox"]) {
        NSSwitch *toggle = [NSSwitch new];
        toggle.identifier = identifier;
        toggle.accessibilityLabel = row[@"label"];
        toggle.target = self;
        toggle.action = @selector(perform:);
        [toggle sizeToFit];
        self.inputs[identifier] = toggle;
        [self.actions setObject:input forKey:toggle];
        return toggle;
    }
    if (identifier && command) {
        NSTextField *field = [FFSettingsNumberField new];
        field.stringValue = input[@"value"];
        field.editable = YES;
        field.selectable = YES;
        field.alignment = NSTextAlignmentCenter;
        field.font = [NSFont monospacedDigitSystemFontOfSize:13 weight:NSFontWeightMedium];
        field.bezeled = NO;
        field.bordered = NO;
        field.drawsBackground = NO;
        field.identifier = identifier;
        field.accessibilityLabel = row[@"label"];
        field.target = self;
        field.action = @selector(perform:);
        self.inputs[identifier] = field;
        NSDictionary *save = @{@"action": command[@"action"], @"input": identifier};
        [self.actions setObject:save forKey:field];
        NSButton *button = [self button:command];
        [self.actions setObject:save forKey:button];
        field.frame = NSMakeRect(0, 8, 62, 17);
        FFSettingsSurface *padding = [[FFSettingsSurface alloc] initWithFrame:NSMakeRect(0, 0, 62, 32)];
        [padding addSubview:field];
        NSView *glass = [self glassWithContent:padding size:padding.frame.size interactive:YES];
        button.frameOrigin = NSMakePoint(68, 0);
        FFSettingsSurface *pair = [[FFSettingsSurface alloc] initWithFrame:NSMakeRect(0, 0, NSMaxX(button.frame), 32)];
        [pair addSubview:glass];
        [pair addSubview:button];
        return pair;
    }
    return command ? [self button:command] : nil;
}

- (void)build:(NSArray *)sections {
    for (NSView *view in self.stack.subviews.copy) [view removeFromSuperview];
    self.actions = [NSMapTable weakToStrongObjectsMapTable];
    self.inputs = [NSMutableDictionary new];
    self.theme = nil;
    CGFloat y = 2, width = 620;
    self.stack.frameSize = NSMakeSize(width, 0);
    for (NSDictionary *section in sections) {
        NSTextField *heading = text(section[@"title"], 13, NSFontWeightSemibold);
        heading.frame = NSMakeRect(14, y + 8, 220, 18);
        if (@available(macOS 26.0, *)) heading.accessibilityRole = NSAccessibilityHeadingRole;
        [self.stack addSubview:heading];
        if (NSDictionary *item = record(section[@"button"])) {
            NSButton *add = [self button:item];
            add.frameOrigin = NSMakePoint(width - 10 - NSWidth(add.frame), y);
            add.autoresizingMask = NSViewMinXMargin;
            [self.stack addSubview:add];
        }
        y += 35;
        FFSettingsCard *card = [[FFSettingsCard alloc] initWithFrame:NSMakeRect(0, y, width, 0)];
        card.autoresizingMask = NSViewWidthSizable;
        card.wantsLayer = YES;
        CGFloat rowY = 6;
        for (NSDictionary *row in section[@"rows"]) {
            FFSettingsSurface *line = [[FFSettingsSurface alloc] initWithFrame:NSMakeRect(0, rowY, width, 43)];
            line.autoresizingMask = NSViewWidthSizable;
            [card addSubview:line];
            NSView *control = [self controlForRow:row];
            CGFloat right = width - 14 - NSWidth(control.frame);
            if (control) {
                control.frameOrigin = NSMakePoint(right, (43 - NSHeight(control.frame)) / 2);
                control.autoresizingMask = NSViewMinXMargin;
                [line addSubview:control];
            }
            NSString *folder = row[@"folder"];
            CGFloat left = folder.length ? 38 : 15;
            NSTextField *label = text(row[@"label"], 13);
            CGFloat preferred = label.fittingSize.width + 1;
            label.frame = NSMakeRect(left, 13, folder.length ? right - left - 10 : preferred, 18);
            if (folder.length) {
                label.autoresizingMask = NSViewWidthSizable;
                label.toolTip = [folder stringByAbbreviatingWithTildeInPath];
                NSImage *image = [NSImage imageWithSystemSymbolName:@"folder" accessibilityDescription:nil];
                NSImageView *icon = [NSImageView imageViewWithImage:image];
                icon.contentTintColor = NSColor.secondaryLabelColor;
                icon.frame = NSMakeRect(14, 13, 16, 16);
                [line addSubview:icon];
                NSMenu *menu = [NSMenu new];
                for (NSArray *item in @[@[@"在 Finder 中显示", @"folder-reveal"], @[@"打开文件夹", @"folder-open"]]) {
                    NSMenuItem *entry = [[NSMenuItem alloc] initWithTitle:item[0] action:@selector(folderCommand:) keyEquivalent:@""];
                    entry.identifier = item[1];
                    entry.representedObject = folder;
                    entry.target = self;
                    [menu addItem:entry];
                }
                line.menu = menu;
                label.menu = menu;
                icon.menu = menu;
            }
            [line addSubview:label];
            if ([row[@"help"] length]) {
                NSImage *image = [NSImage imageWithSystemSymbolName:@"info.circle" accessibilityDescription:nil];
                NSButton *info = [NSButton buttonWithImage:image target:self action:@selector(showHelp:)];
                info.bordered = NO;
                info.contentTintColor = NSColor.secondaryLabelColor;
                info.toolTip = row[@"help"];
                info.accessibilityLabel = [row[@"label"] stringByAppendingString:@"说明"];
                info.accessibilityHelp = row[@"help"];
                info.frame = NSMakeRect(NSMaxX(label.frame) + 5, 10, 24, 24);
                [line addSubview:info];
            }
            rowY += NSHeight(line.frame);
        }
        card.frameSize = NSMakeSize(width, rowY + 6);
        [self.stack addSubview:card];
        y += NSHeight(card.frame) + 17;
    }
    self.stack.frameSize = NSMakeSize(width, y);
    [self.root.window recalculateKeyViewLoop];
}

- (void)showHelp:(NSButton *)sender {
    NSViewController *content = [NSViewController new];
    content.view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 260, 75)];
    NSTextField *label = [NSTextField wrappingLabelWithString:sender.toolTip];
    label.frame = NSInsetRect(content.view.bounds, 14, 12);
    [content.view addSubview:label];
    [self.helpPopover close];
    self.helpPopover = [NSPopover new];
    self.helpPopover.contentViewController = content;
    self.helpPopover.behavior = NSPopoverBehaviorTransient;
    [self.helpPopover showRelativeToRect:sender.bounds ofView:sender preferredEdge:NSRectEdgeMaxX];
}

- (void)sync:(NSDictionary *)data {
    NSArray *sections = data[@"sections"];
    const BOOL dark = [data[@"theme"] isEqual:@"dark"];
    self.root.appearance = [NSAppearance appearanceNamed:dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
    CGFloat scrollY = NSMinY(self.scroll.contentView.bounds);
    // A state change updates the controls in place. Folder additions and removals change the row structure.
    if (!self.sections || ![[self.sections valueForKeyPath:@"rows.folder"] isEqual:[sections valueForKeyPath:@"rows.folder"]]) {
        [self build:sections];
    }
    self.sections = sections;
    for (NSDictionary *section in sections) {
        for (NSDictionary *row in section[@"rows"]) {
            NSDictionary *input = record(row[@"input"]);
            if (input) {
                NSControl *control = self.inputs[input[@"id"]];
                if ([control isKindOfClass:NSSwitch.class]) {
                    ((NSSwitch *)control).state = [input[@"checked"] boolValue] ? NSControlStateValueOn : NSControlStateValueOff;
                } else if (!control.currentEditor) control.stringValue = input[@"value"];
            }
            NSArray *segments = row[@"segments"];
            for (NSUInteger i = 0; i < segments.count; ++i) {
                if ([segments[i][@"selected"] boolValue]) self.theme.selectedSegment = i;
            }
        }
    }
    self.scroll.frame = self.root.bounds;
    CGFloat width = NSWidth(self.scroll.contentView.bounds);
    CGFloat stackWidth = MIN(650, width - 52);
    self.document.frameSize = NSMakeSize(width, MAX(NSHeight(self.stack.frame) + 18, NSHeight(self.scroll.contentView.bounds)));
    self.stack.frame = NSMakeRect(floor((width - stackWidth) / 2), 4, stackWidth, NSHeight(self.stack.frame));
    [self.scroll.contentView scrollToPoint:NSMakePoint(0, MIN(scrollY, NSHeight(self.document.frame) - NSHeight(self.scroll.contentView.bounds)))];
    [self.scroll reflectScrolledClipView:self.scroll.contentView];
    self.notice.stringValue = data[@"notice"];
    self.notice.hidden = !self.notice.stringValue.length;
    self.notice.alignment = NSTextAlignmentCenter;
    self.notice.textColor = [data[@"error"] boolValue] ? NSColor.systemRedColor : NSColor.labelColor;
    CGFloat noticeWidth = MIN(width - 40, self.notice.fittingSize.width + 32);
    self.notice.frame = NSMakeRect(width - noticeWidth - 20, NSHeight(self.root.bounds) - 49, noticeWidth, 30);
    self.notice.layer.cornerRadius = 15;
    self.notice.layer.backgroundColor = NSColor.controlBackgroundColor.CGColor;
}
@end

static napi_value onAction(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value callback;
    napi_get_cb_info(env, info, &argc, &callback, nullptr, nullptr);
    napi_valuetype type;
    if (argc != 1 || napi_typeof(env, callback, &type) != napi_ok || type != napi_function) return nullptr;
    if (actionCallback) napi_delete_reference(env, actionCallback);
    actionEnv = env;
    napi_create_reference(env, callback, 1, &actionCallback);
    return nullptr;
}

static napi_value syncSettings(napi_env env, napi_callback_info info) {
    size_t argc = 2, length = 0, bytes = 0;
    napi_value args[2], result;
    napi_get_boolean(env, false, &result);
    if (![NSThread isMainThread] || !NSClassFromString(@"NSGlassEffectView")) return result;
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    void *buffer;
    if (argc != 2 || napi_get_buffer_info(env, args[0], &buffer, &bytes) != napi_ok || bytes != sizeof(void *)
        || napi_get_value_string_utf8(env, args[1], nullptr, 0, &length) != napi_ok) return result;
    NSMutableData *json = [NSMutableData dataWithLength:length + 1];
    napi_get_value_string_utf8(env, args[1], static_cast<char *>(json.mutableBytes), json.length, &length);
    json.length = length;
    NSDictionary *data = record([NSJSONSerialization JSONObjectWithData:json options:NSJSONReadingFragmentsAllowed error:nullptr]);
    NSView *host = (__bridge NSView *)(*static_cast<void **>(buffer));
    if (!host) return result;
    static char key;
    FFNativeSettings *settings = objc_getAssociatedObject(host, &key);
    if (!data) {
        if (settings && !settings.root.isHidden) {
            [settings.helpPopover close];
            NSResponder *responder = host.window.firstResponder;
            if ([responder isKindOfClass:NSView.class] && [(NSView *)responder isDescendantOf:settings.root]) {
                [host.window makeFirstResponder:host];
            }
            settings.root.hidden = YES;
            NSMutableArray *children = host.window.accessibilityChildren.mutableCopy;
            [children removeObjectIdenticalTo:settings.root];
            host.window.accessibilityChildren = children;
        }
        return result;
    }
    NSArray *rect = data[@"rect"];
    if (rect.count != 4 || [rect[2] doubleValue] < 100 || [rect[3] doubleValue] < 100) return result;
    if (!settings) {
        settings = [FFNativeSettings new];
        settings.root.hidden = YES;
        [host addSubview:settings.root positioned:NSWindowAbove relativeTo:nil];
        objc_setAssociatedObject(host, &key, settings, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    const CGFloat x = [rect[0] doubleValue], y = [rect[1] doubleValue];
    const CGFloat w = [rect[2] doubleValue], h = [rect[3] doubleValue];
    settings.root.frame = NSMakeRect(x, host.isFlipped ? y : NSHeight(host.bounds) - y - h, w, h);
    [settings sync:data];
    if (settings.root.isHidden) {
        settings.root.hidden = NO;
        NSArray *children = host.window.accessibilityChildren ?: @[];
        if (![children containsObject:settings.root]) {
            host.window.accessibilityChildren = [children arrayByAddingObject:settings.root];
        }
        [host.window recalculateKeyViewLoop];
    }
    napi_get_boolean(env, true, &result);
    return result;
}

napi_value createStatusMenu(napi_env env, napi_callback_info info);
napi_value updateStatusMenu(napi_env env, napi_callback_info info);

struct CloudDownload {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::string path;
    std::string error;
    std::string result;
    bool trash;
};

static napi_value fileOperation(napi_env env, napi_callback_info info, bool trash) {
    size_t argc = 1, length = 0;
    napi_value argument, promise, name;
    napi_get_cb_info(env, info, &argc, &argument, nullptr, nullptr);
    if (argc != 1 || napi_get_value_string_utf8(env, argument, nullptr, 0, &length) != napi_ok || !length) {
        napi_throw_type_error(env, nullptr, "iCloud path required");
        return nullptr;
    }
    auto *request = new CloudDownload;
    request->trash = trash;
    request->path.resize(length + 1);
    napi_get_value_string_utf8(env, argument, request->path.data(), request->path.size(), &length);
    request->path.resize(length);
    napi_create_promise(env, &request->deferred, &promise);
    napi_create_string_utf8(env, trash ? "Move to Trash" : "iCloud download", NAPI_AUTO_LENGTH, &name);
    auto start = [](napi_env, void *data) {
        @autoreleasepool {
            auto *job = static_cast<CloudDownload *>(data);
            NSString *path = [NSString stringWithUTF8String:job->path.c_str()];
            NSError *error = nil;
            NSURL *url = path ? [NSURL fileURLWithPath:path] : nil;
            NSURL *destination = nil;
            const bool ok = url && (job->trash
                ? [NSFileManager.defaultManager trashItemAtURL:url resultingItemURL:&destination error:&error]
                : [NSFileManager.defaultManager startDownloadingUbiquitousItemAtURL:url error:&error]);
            if (!ok) job->error = error.localizedDescription.UTF8String ?: (job->trash ? "无法移到废纸篓" : "无法开始 iCloud 下载");
            if (destination.isFileURL && destination.path.UTF8String) job->result = destination.path.UTF8String;
        }
    };
    auto finish = [](napi_env environment, napi_status status, void *data) {
        auto *job = static_cast<CloudDownload *>(data);
        napi_value value;
        if (status == napi_ok && job->error.empty()) {
            if (job->result.empty()) napi_get_undefined(environment, &value);
            else napi_create_string_utf8(environment, job->result.c_str(), job->result.size(), &value);
            napi_resolve_deferred(environment, job->deferred, value);
        } else {
            napi_value message;
            const char *description = job->error.empty() ? "文件操作已取消" : job->error.c_str();
            napi_create_string_utf8(environment, description, NAPI_AUTO_LENGTH, &message);
            napi_create_error(environment, nullptr, message, &value);
            napi_reject_deferred(environment, job->deferred, value);
        }
        napi_delete_async_work(environment, job->work);
        delete job;
    };
    if (napi_create_async_work(env, nullptr, name, start, finish, request, &request->work) != napi_ok
        || napi_queue_async_work(env, request->work) != napi_ok) {
        if (request->work) napi_delete_async_work(env, request->work);
        delete request;
        napi_throw_error(env, nullptr, "无法提交文件操作");
        return nullptr;
    }
    return promise;
}

static napi_value downloadCloud(napi_env env, napi_callback_info info) { return fileOperation(env, info, false); }
static napi_value trashFile(napi_env env, napi_callback_info info) { return fileOperation(env, info, true); }

static napi_value initialize(napi_env env, napi_value exports) {
    napi_property_descriptor methods[] = {
        {"onAction", nullptr, onAction, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"sync", nullptr, syncSettings, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"createStatusMenu", nullptr, createStatusMenu, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"updateStatusMenu", nullptr, updateStatusMenu, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"trashFile", nullptr, trashFile, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"downloadCloud", nullptr, downloadCloud, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}
NAPI_MODULE(filefilter_settings, initialize)
