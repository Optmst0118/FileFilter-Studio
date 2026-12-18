#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <node_api.h>
#include <cmath>
#include <string>

void emitNativeAction(NSString *action, NSString *value, NSString *input);

static NSColor *tone(CGFloat r, CGFloat g, CGFloat b, CGFloat alpha = 1) {
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:alpha];
}

static NSTextField *caption(NSString *text, NSRect frame, CGFloat size, NSFontWeight weight, NSColor *color) {
    NSTextField *label = [NSTextField labelWithString:text ?: @""];
    label.frame = frame;
    label.font = [NSFont systemFontOfSize:size weight:weight];
    label.textColor = color;
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    return label;
}

@interface FFTraySurface : NSView
@end
@implementation FFTraySurface
- (BOOL)isFlipped { return YES; }
@end

@interface FFTrayRoute : NSButton
@property NSString *folder;
@end
@implementation FFTrayRoute
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return [super hitTest:point] ? self : nil; }
@end

@interface FFTrayRibbons : FFTraySurface
@property NSArray<NSDictionary *> *routes;
@property NSTimer *glints;
- (void)play;
- (void)pause;
@end

@implementation FFTrayRibbons
- (void)play {
    if (self.glints || NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) return;
    __weak FFTrayRibbons *canvas = self;
    self.glints = [NSTimer timerWithTimeInterval:1.0 / 30 repeats:YES block:^(__unused NSTimer *timer) {
        [canvas setNeedsDisplay:YES];
    }];
    [NSRunLoop.mainRunLoop addTimer:self.glints forMode:NSRunLoopCommonModes];
}

- (void)pause {
    [self.glints invalidate];
    self.glints = nil;
}

- (void)drawRect:(NSRect)dirtyRect {
    [super drawRect:dirtyRect];
    if (!self.routes.count) return;
    CGContextRef context = NSGraphicsContext.currentContext.CGContext;
    CGFloat maxCount = 1, maxBytes = 1;
    for (NSDictionary *route in self.routes) {
        maxCount = MAX(maxCount, [route[@"count"] doubleValue]);
        maxBytes = MAX(maxBytes, [route[@"bytes"] doubleValue]);
    }
    NSArray *colors = @[(__bridge id)tone(.99, .44, .14, .49).CGColor, (__bridge id)tone(.90, .30, .26, .64).CGColor];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGGradientRef gradient = CGGradientCreateWithColors(space, (__bridge CFArrayRef)colors, nullptr);
    CGColorSpaceRelease(space);
    CGFloat sourceY = 113 - (self.routes.count - 1) * 7;
    const CGFloat firstY = 116 - (self.routes.count - 1) * 23;
    const double now = NSProcessInfo.processInfo.systemUptime;
    for (NSUInteger i = 0; i < self.routes.count; ++i) {
        NSDictionary *route = self.routes[i];
        CGFloat width = 5 + 11 * std::pow(.6 * [route[@"count"] doubleValue] / maxCount
            + .4 * [route[@"bytes"] doubleValue] / maxBytes, .72);
        const CGPoint a = CGPointMake(114, sourceY + i * 14), b = CGPointMake(146, a.y + 2);
        const CGPoint d = CGPointMake(219, firstY + i * 46), c = CGPointMake(184, d.y);
        CGMutablePathRef line = CGPathCreateMutable();
        CGPathMoveToPoint(line, nullptr, a.x, a.y);
        CGPathAddCurveToPoint(line, nullptr, b.x, b.y, c.x, c.y, d.x, d.y);
        CGPathRef stroke = CGPathCreateCopyByStrokingPath(line, nullptr, width, kCGLineCapRound, kCGLineJoinRound, 1);
        CGContextSaveGState(context);
        CGContextAddPath(context, stroke);
        CGContextClip(context);
        CGContextDrawLinearGradient(context, gradient, a, d, 0);
        CGContextRestoreGState(context);
        CGContextSetStrokeColorWithColor(context, tone(1, .81, .69, .48).CGColor);
        CGContextSetLineWidth(context, .75);
        CGContextAddPath(context, line);
        CGContextStrokePath(context);
        if (self.glints && !NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion) {
            for (int dot = 0; dot < 3; ++dot) {
                const CGFloat t = std::fmod(now / 4.1 + dot / 3.0 + i * .13, 1.0), u = 1 - t;
                const CGFloat x = u*u*u*a.x + 3*u*u*t*b.x + 3*u*t*t*c.x + t*t*t*d.x;
                const CGFloat y = u*u*u*a.y + 3*u*u*t*b.y + 3*u*t*t*c.y + t*t*t*d.y;
                const CGFloat opacity = std::sin(t * 3.14159265) * .9;
                CGContextSetFillColorWithColor(context, tone(1, .76, .54, opacity * .24).CGColor);
                CGContextFillEllipseInRect(context, CGRectMake(x - 4, y - 2.5, 8, 5));
                CGContextSetFillColorWithColor(context, tone(1, .91, .80, opacity).CGColor);
                CGContextFillEllipseInRect(context, CGRectMake(x - 1.4, y - 1, 2.8, 2));
            }
        }
        CGPathRelease(stroke);
        CGPathRelease(line);
    }
    CGGradientRelease(gradient);
}
@end

@interface FFStatusMenu : NSObject <NSPopoverDelegate>
@property NSStatusItem *status;
@property NSMenuItem *inbox;
@property NSMenuItem *scan;
@property NSMenu *commands;
@property NSPopover *popover;
@property NSDictionary *model;
@property NSDictionary *chartModel;
@property FFTraySurface *chart;
@property FFTrayRibbons *ribbons;
@property NSTextField *notice;
@property NSArray<NSTextField *> *metrics;
@property NSButton *scanButton;
@property BOOL busy;
- (instancetype)initWithIcon:(NSString *)basePath name:(NSString *)name;
- (void)updateInbox:(NSString *)inbox scan:(NSString *)scan busy:(BOOL)busy model:(NSDictionary *)model;
@end

@implementation FFStatusMenu
- (instancetype)initWithIcon:(NSString *)basePath name:(NSString *)name {
    if (!(self = [super init])) return nil;
    NSImage *icon = [[NSImage alloc] initWithContentsOfFile:basePath];
    if (!icon || !name.length) return nil;
    NSString *retinaPath = [[basePath stringByDeletingPathExtension] stringByAppendingString:@"@2x.png"];
    NSImageRep *retina = [NSImageRep imageRepWithContentsOfFile:retinaPath];
    if (retina) {
        retina.size = icon.size;
        [icon addRepresentation:retina];
    }
    [icon setTemplate:YES];
    self.status = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    self.status.button.image = icon;
    self.status.button.toolTip = name;
    self.status.button.accessibilityLabel = name;

    NSMenu *menu = [[NSMenu alloc] initWithTitle:name];
    menu.autoenablesItems = NO;
    if (@available(macOS 14.0, *)) [menu addItem:[NSMenuItem sectionHeaderWithTitle:@"FileFilter"]];
    self.inbox = [self item:@"打开收件箱" symbol:@"tray" action:@"inbox" shortcut:@""];
    self.scan = [self item:@"重新扫描" symbol:@"arrow.clockwise" action:@"scan" shortcut:@""];
    [menu addItem:self.inbox];
    [menu addItem:self.scan];
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItem:[self item:@"归档记录" symbol:@"clock.arrow.circlepath" action:@"activity" shortcut:@""]];
    [menu addItem:[self item:@"设置…" symbol:@"gearshape" action:@"settings" shortcut:@","]];
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItem:[self item:@"退出 FileFilter" symbol:nil action:@"quit" shortcut:@"q"]];
    self.commands = menu;
    self.status.button.target = self;
    self.status.button.action = @selector(toggle:);
    [self.status.button sendActionOn:NSEventMaskLeftMouseUp | NSEventMaskRightMouseUp];
    return self;
}

- (NSMenuItem *)item:(NSString *)title symbol:(NSString *)symbol action:(NSString *)action shortcut:(NSString *)shortcut {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:@selector(choose:) keyEquivalent:shortcut];
    item.target = self;
    item.identifier = action;
    if (symbol) {
        item.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:nil];
        if (@available(macOS 27.0, *)) item.preferredImageVisibility = NSMenuItemImageVisibilityVisible;
    }
    return item;
}

- (void)updateInbox:(NSString *)inbox scan:(NSString *)scan busy:(BOOL)busy model:(NSDictionary *)model {
    if (@available(macOS 14.4, *)) {
        self.inbox.subtitle = inbox;
        self.scan.subtitle = scan.length ? scan : nil;
    }
    self.scan.enabled = !busy;
    self.busy = busy;
    self.model = model;
    if (self.popover.isShown) [self syncPopover];
}

- (void)choose:(NSMenuItem *)item {
    emitNativeAction(@"status-menu", item.identifier, @"");
}

- (void)toggle:(NSStatusBarButton *)button {
    if (NSApp.currentEvent.type == NSEventTypeRightMouseUp
        || (NSApp.currentEvent.modifierFlags & NSEventModifierFlagControl)) {
        [self.popover performClose:nil];
        [self.commands popUpMenuPositioningItem:nil atLocation:NSMakePoint(0, 0) inView:button];
        return;
    }
    if (self.popover.isShown) {
        [self.popover performClose:nil];
        return;
    }
    if (!self.popover) [self buildPopover];
    [self syncPopover];
    [self.popover showRelativeToRect:button.bounds ofView:button preferredEdge:NSRectEdgeMinY];
    [self.ribbons play];
}

- (void)popoverDidClose:(NSNotification *)notification {
    [self.ribbons pause];
}

- (NSButton *)button:(NSString *)action title:(NSString *)title symbol:(NSString *)symbol frame:(NSRect)frame {
    NSButton *button = [NSButton buttonWithTitle:title target:self action:@selector(popoverAction:)];
    if (symbol) {
        button.image = [NSImage imageWithSystemSymbolName:symbol accessibilityDescription:title];
        button.imagePosition = NSImageOnly;
    }
    if (@available(macOS 26.0, *)) {
        button.bezelStyle = NSBezelStyleGlass;
        button.borderShape = symbol ? NSControlBorderShapeCircle : NSControlBorderShapeCapsule;
    } else button.bezelStyle = NSBezelStylePush;
    button.frame = frame;
    button.identifier = action;
    button.toolTip = title;
    button.accessibilityLabel = title;
    return button;
}

- (void)popoverAction:(NSButton *)button {
    NSString *action = button.identifier;
    if (![action isEqualToString:@"scan"]) [self.popover performClose:nil];
    NSString *folder = [button isKindOfClass:FFTrayRoute.class] ? ((FFTrayRoute *)button).folder : nil;
    emitNativeAction(@"status-menu", action, folder ?: @"");
}

- (void)buildPopover {
    FFTraySurface *root = [[FFTraySurface alloc] initWithFrame:NSMakeRect(0, 0, 420, 376)];
    [root addSubview:caption(@"FileFilter", NSMakeRect(17, 14, 220, 27), 18, NSFontWeightSemibold, NSColor.labelColor)];
    self.scanButton = [self button:@"scan" title:@"重新扫描" symbol:@"arrow.clockwise" frame:NSMakeRect(333, 10, 33, 32)];
    [root addSubview:self.scanButton];
    [root addSubview:[self button:@"settings" title:@"设置" symbol:@"gearshape" frame:NSMakeRect(373, 10, 33, 32)]];
    NSArray *labels = @[@"待分配", @"可归档", @"已到期"];
    NSMutableArray *metrics = [NSMutableArray arrayWithCapacity:3];
    for (NSUInteger i = 0; i < labels.count; ++i) {
        CGFloat x = 18 + i * 132;
        NSTextField *value = caption(@"—", NSMakeRect(x, 48, 114, 28), 23, NSFontWeightSemibold, NSColor.labelColor);
        value.font = [NSFont monospacedDigitSystemFontOfSize:23 weight:NSFontWeightSemibold];
        value.identifier = @[@"pending-count", @"ready-count", @"due-count"][i];
        [root addSubview:value];
        [root addSubview:caption(labels[i], NSMakeRect(x + 1, 77, 108, 17), 11, NSFontWeightMedium, NSColor.secondaryLabelColor)];
        [metrics addObject:value];
    }
    self.metrics = metrics;
    self.chart = [[FFTraySurface alloc] initWithFrame:NSMakeRect(13, 105, 394, 217)];
    self.chart.wantsLayer = YES;
    self.chart.layer.backgroundColor = tone(.126, .130, .129).CGColor;
    self.chart.layer.cornerRadius = 17;
    self.chart.layer.cornerCurve = kCACornerCurveContinuous;
    self.chart.layer.borderWidth = 1;
    self.chart.layer.borderColor = tone(.32, .34, .32).CGColor;
    self.chart.layer.masksToBounds = YES;
    [root addSubview:self.chart];
    self.notice = caption(@"", NSMakeRect(17, 339, 161, 21), 10.5, NSFontWeightRegular, NSColor.secondaryLabelColor);
    [root addSubview:self.notice];
    [root addSubview:[self button:@"activity" title:@"归档记录" symbol:nil frame:NSMakeRect(184, 330, 99, 34)]];
    [root addSubview:[self button:@"inbox" title:@"打开收件箱" symbol:nil frame:NSMakeRect(290, 330, 116, 34)]];
    NSViewController *controller = [NSViewController new];
    controller.view = root;
    self.popover = [NSPopover new];
    self.popover.contentViewController = controller;
    self.popover.contentSize = root.frame.size;
    self.popover.behavior = NSPopoverBehaviorTransient;
    self.popover.delegate = self;
}

- (FFTrayRoute *)tile:(NSRect)frame action:(NSString *)action color:(NSColor *)color edge:(NSColor *)edge {
    FFTrayRoute *tile = [[FFTrayRoute alloc] initWithFrame:frame];
    tile.title = @"";
    tile.bordered = NO;
    tile.wantsLayer = YES;
    tile.layer.backgroundColor = color.CGColor;
    tile.layer.cornerRadius = 11;
    tile.layer.cornerCurve = kCACornerCurveContinuous;
    tile.layer.borderColor = edge.CGColor;
    tile.layer.borderWidth = 1;
    tile.target = self;
    tile.action = @selector(popoverAction:);
    tile.identifier = action;
    return tile;
}

- (void)symbol:(NSString *)name inView:(NSView *)view frame:(NSRect)frame tint:(NSColor *)tint {
    NSImage *image = [NSImage imageWithSystemSymbolName:name accessibilityDescription:nil];
    NSImageView *icon = [NSImageView imageViewWithImage:image];
    icon.frame = frame;
    icon.contentTintColor = tint;
    [view addSubview:icon];
}

- (void)syncPopover {
    NSDictionary *model = self.model ?: @{};
    NSArray *keys = @[@"pending", @"ready", @"due"];
    for (NSUInteger i = 0; i < keys.count; ++i) {
        self.metrics[i].stringValue = model[keys[i]] ?: @"—";
    }
    self.notice.stringValue = model[@"status"] ?: @"";
    self.notice.toolTip = self.notice.stringValue;
    self.scanButton.enabled = !self.busy;
    NSDictionary *chartModel = @{
        @"source": model[@"source"] ?: @"监视位置", @"locations": model[@"locations"] ?: @[],
        @"total": model[@"total"] ?: @"—", @"size": model[@"size"] ?: @"", @"routes": model[@"routes"] ?: @[],
        @"routeCount": model[@"routeCount"] ?: @0,
    };
    if ([chartModel isEqual:self.chartModel]) return;
    self.chartModel = chartModel;
    [self.ribbons pause];
    for (NSView *child in self.chart.subviews.copy) [child removeFromSuperview];
    NSColor *silver = tone(.76, .78, .76), *white = tone(.95, .95, .94);
    NSColor *copperInk = tone(.16, .09, .05);
    self.ribbons = [[FFTrayRibbons alloc] initWithFrame:self.chart.bounds];
    self.ribbons.routes = chartModel[@"routes"];
    [self.chart addSubview:self.ribbons];
    [self.chart addSubview:caption(@"来源", NSMakeRect(13, 9, 102, 16), 10, NSFontWeightSemibold, silver)];
    NSNumber *routeCount = chartModel[@"routeCount"];
    NSString *heading = routeCount.integerValue ? [NSString stringWithFormat:@"归档去向 · %@", routeCount] : @"归档去向";
    [self.chart addSubview:caption(heading, NSMakeRect(216, 9, 161, 16), 10, NSFontWeightSemibold, silver)];
    FFTrayRoute *source = [self tile:NSMakeRect(12, 69, 105, 88) action:@"inbox"
                              color:tone(.96, .48, .22) edge:tone(1, .65, .41)];
    [self symbol:@"tray.and.arrow.down" inView:source frame:NSMakeRect(9, 8, 17, 17) tint:copperInk];
    [source addSubview:caption(chartModel[@"total"], NSMakeRect(9, 23, 85, 25), 22, NSFontWeightSemibold, copperInk)];
    [source addSubview:caption(chartModel[@"source"], NSMakeRect(9, 51, 86, 17), 11, NSFontWeightSemibold, copperInk)];
    [source addSubview:caption(chartModel[@"size"], NSMakeRect(9, 68, 86, 14), 10, NSFontWeightMedium, copperInk)];
    source.accessibilityLabel = [NSString stringWithFormat:@"%@，%@ 项，%@，打开收件箱",
        chartModel[@"source"], chartModel[@"total"], chartModel[@"size"]];
    source.toolTip = [chartModel[@"locations"] componentsJoinedByString:@"、"];
    [self.chart addSubview:source];
    CGFloat y = 96 - (self.ribbons.routes.count ? (self.ribbons.routes.count - 1) * 23 : 0);
    if (!self.ribbons.routes.count) {
        [self.chart addSubview:caption(@"暂无归档去向", NSMakeRect(216, 105, 151, 19), 12, NSFontWeightMedium, silver)];
    }
    for (NSDictionary *route in self.ribbons.routes) {
        FFTrayRoute *tile = [self tile:NSMakeRect(216, y, 165, 40) action:@"route"
                                color:tone(.32, .33, .35) edge:tone(.46, .47, .48)];
        tile.folder = route[@"path"];
        tile.toolTip = route[@"name"];
        tile.accessibilityLabel = [NSString stringWithFormat:@"%@，%@ 项，%@", route[@"name"], route[@"count"], route[@"size"]];
        [self symbol:@"folder" inView:tile frame:NSMakeRect(8, 11, 17, 17) tint:white];
        [tile addSubview:caption(route[@"name"], NSMakeRect(31, 4, 102, 17), 11.5, NSFontWeightSemibold, white)];
        [tile addSubview:caption(route[@"size"], NSMakeRect(31, 21, 102, 15), 10, NSFontWeightRegular, silver)];
        NSTextField *count = caption([route[@"count"] stringValue], NSMakeRect(132, 11, 23, 18), 13, NSFontWeightSemibold, white);
        count.alignment = NSTextAlignmentRight;
        [tile addSubview:count];
        [self.chart addSubview:tile];
        y += 46;
    }
    [self.ribbons setNeedsDisplay:YES];
    if (self.popover.isShown) [self.ribbons play];
}
@end

static FFStatusMenu *statusMenu;

static NSString *readString(napi_env env, napi_value value) {
    size_t length;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok) return nil;
    std::string bytes(length + 1, '\0');
    if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &length) != napi_ok) return nil;
    return [[NSString alloc] initWithBytes:bytes.data() length:length encoding:NSUTF8StringEncoding];
}

napi_value createStatusMenu(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2], result;
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (@available(macOS 14.4, *)) {
        if (argc == 2 && [NSThread isMainThread] && !statusMenu) {
            NSString *path = readString(env, args[0]);
            NSString *name = readString(env, args[1]);
            if (path && name) statusMenu = [[FFStatusMenu alloc] initWithIcon:path name:name];
        }
    }
    napi_get_boolean(env, statusMenu != nil, &result);
    return result;
}

napi_value updateStatusMenu(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    bool busy;
    if (argc == 4 && statusMenu && [NSThread isMainThread] && napi_get_value_bool(env, args[2], &busy) == napi_ok) {
        NSData *json = [readString(env, args[3]) dataUsingEncoding:NSUTF8StringEncoding];
        id model = json ? [NSJSONSerialization JSONObjectWithData:json options:0 error:nullptr] : nil;
        if ([model isKindOfClass:NSDictionary.class]) {
            [statusMenu updateInbox:readString(env, args[0]) scan:readString(env, args[1]) busy:busy model:model];
        }
    }
    return nullptr;
}
